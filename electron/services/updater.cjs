const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const DEFAULT_OWNER = 'matheussveigaa';
const DEFAULT_REPO = 'agent-arsenal';
const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4h
const DEFAULT_STARTUP_DELAY_MS = 3500;
const GITHUB_ACCEPT = 'application/vnd.github+json';
const exec = promisify(execFile);

function parseVersion(raw) {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    normalized: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}${match[4] ? `-${match[4]}` : ''}`,
  };
}

function compareVersions(aRaw, bRaw) {
  const a = parseVersion(aRaw);
  const b = parseVersion(bRaw);
  if (!a || !b) return 0;

  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (!aPre.length && !bPre.length) return 0;
  if (!aPre.length) return 1;
  if (!bPre.length) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const left = aPre[i];
    const right = bPre[i];
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) return Number(left) > Number(right) ? 1 : -1;
    if (leftNum) return -1;
    if (rightNum) return 1;
    return left > right ? 1 : -1;
  }
  return 0;
}

function isAllowedUrl(url, allowLocalHttp = false) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return true;
    if (allowLocalHttp && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function readLinuxManifest(env = process.env, homeDir = os.homedir()) {
  const candidates = [];
  if (env.APPIMAGE) {
    candidates.push(path.join(path.dirname(env.APPIMAGE), 'manifest.env'));
  }
  const dataHome = env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share');
  candidates.push(path.join(dataHome, 'agent-arsenal', 'manifest.env'));
  candidates.push('/opt/agent-arsenal/manifest.env');

  for (const manifestPath of candidates) {
    try {
      if (!fs.existsSync(manifestPath)) continue;
      const content = fs.readFileSync(manifestPath, 'utf8');
      const map = {};
      for (const line of content.split(/\r?\n/)) {
        const idx = line.indexOf('=');
        if (idx > 0) {
          map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
        }
      }
      return {
        manifestPath,
        installDir: map.INSTALL_DIR || path.dirname(manifestPath),
        systemInstall: map.SYSTEM_INSTALL === '1',
      };
    } catch {
      // ignore unreadable manifest
    }
  }
  return null;
}

function detectInstallEnvironment({ platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  if (platform === 'win32') {
    return { supported: true, mode: 'windows-nsis', manifest: null, appImagePath: null };
  }
  if (platform === 'linux') {
    const appImagePath = env.APPIMAGE ? path.resolve(env.APPIMAGE) : null;
    const manifest = readLinuxManifest(env, homeDir);
    if (appImagePath && (!manifest || path.dirname(appImagePath) !== path.resolve(manifest.installDir))) {
      return { supported: true, mode: 'linux-appimage', manifest: null, appImagePath };
    }
    return { supported: true, mode: 'linux-run', manifest, appImagePath };
  }
  return { supported: false, mode: 'unsupported', manifest: null, appImagePath: null };
}

function selectReleaseAsset(assets, { platform = process.platform, mode = null } = {}) {
  if (!Array.isArray(assets) || !assets.length) return null;
  const normalized = assets
    .filter(asset => asset && typeof asset.name === 'string' && typeof asset.browser_download_url === 'string')
    .map(asset => ({
      name: path.basename(asset.name),
      downloadUrl: asset.browser_download_url,
      size: Number(asset.size || 0),
    }));

  if (platform === 'win32') {
    const exe = normalized.find(a => /setup.*\.exe$/i.test(a.name))
      || normalized.find(a => /\.exe$/i.test(a.name));
    return exe ? { ...exe, kind: 'windows-nsis' } : null;
  }

  if (platform === 'linux') {
    const runAsset = normalized.find(a => /\.run$/i.test(a.name));
    const appImageAsset = normalized.find(a => /\.AppImage$/i.test(a.name));
    if (mode === 'linux-appimage') {
      if (appImageAsset) return { ...appImageAsset, kind: 'linux-appimage' };
      if (runAsset) return { ...runAsset, kind: 'linux-run' };
      return null;
    }
    if (runAsset) return { ...runAsset, kind: 'linux-run' };
    if (appImageAsset) return { ...appImageAsset, kind: 'linux-appimage' };
    return null;
  }

  return null;
}

function normalizeAssetNameForMatch(name) {
  return path.basename(String(name || '')).replace(/[\s.]+/g, '.').toLowerCase();
}

function parseSha256Sums(content, targetFileName) {
  const base = path.basename(targetFileName);
  const normalizedTarget = normalizeAssetNameForMatch(base);
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const file = path.basename(match[2].trim());
    if (file === base || normalizeAssetNameForMatch(file) === normalizedTarget) {
      return { algorithm: 'sha256', encoding: 'hex', expected: match[1].toLowerCase() };
    }
  }
  return null;
}

function parseElectronBuilderYmlChecksum(content, targetFileName) {
  const text = String(content || '');
  const base = path.basename(targetFileName);
  const normalizedTarget = normalizeAssetNameForMatch(base);
  const pathMatch = /^path:\s*['"]?(.+?)['"]?\s*$/m.exec(text);
  const sha512Match = /^sha512:\s*['"]?([A-Za-z0-9+/=]+)['"]?\s*$/m.exec(text);
  if (pathMatch && sha512Match) {
    const ymlFile = path.basename(pathMatch[1].trim());
    if (ymlFile === base || normalizeAssetNameForMatch(ymlFile) === normalizedTarget) {
      return { algorithm: 'sha512', encoding: 'base64', expected: sha512Match[1].trim() };
    }
  }
  return null;
}

/**
 * @param {string} filePath
 * @param {string} [algorithm]
 * @param {import('node:crypto').BinaryToTextEncoding} [encoding]
 */
async function computeFileHash(filePath, algorithm = 'sha256', encoding = 'hex') {
  const hash = crypto.createHash(algorithm);
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest(encoding);
}

async function verifyDownloadedChecksum(filePath, checksumSpec) {
  if (!checksumSpec) return { verified: false, skipped: true };
  const actual = await computeFileHash(filePath, checksumSpec.algorithm, checksumSpec.encoding);
  const expected = checksumSpec.encoding === 'hex'
    ? checksumSpec.expected.toLowerCase()
    : checksumSpec.expected;
  const actualNormalized = checksumSpec.encoding === 'hex' ? actual.toLowerCase() : actual;
  if (actualNormalized !== expected) {
    throw new Error(`Falha na verificação de integridade (${checksumSpec.algorithm.toUpperCase()}) do instalador baixado.`);
  }
  return { verified: true, skipped: false };
}

function shellEscapeSingle(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildLinuxRunHelperScript({ pid, installerPath, installDir, systemInstall, scriptPath }) {
  const dirArg = installDir ? ` --dir ${shellEscapeSingle(installDir)}` : '';
  const sysArg = systemInstall ? ' --system' : '';
  const runCmd = `bash ${shellEscapeSingle(installerPath)} --yes --launch${sysArg}${dirArg}`;
  const execLine = systemInstall
    ? `if command -v pkexec >/dev/null 2>&1; then pkexec ${runCmd}; else ${runCmd}; fi`
    : runCmd;

  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `TARGET_PID=${Number(pid)}`,
    'for _ in $(seq 1 60); do',
    '  if ! kill -0 "$TARGET_PID" 2>/dev/null; then',
    '    break',
    '  fi',
    '  sleep 0.25',
    'done',
    `chmod 0755 ${shellEscapeSingle(installerPath)}`,
    execLine,
    `rm -f ${shellEscapeSingle(installerPath)} ${shellEscapeSingle(scriptPath)}`,
    '',
  ].join('\n');
}

/**
 * @param {{ pkg?: any, env?: NodeJS.ProcessEnv }} [options]
 */
function resolveFeedConfig({ pkg = undefined, env = process.env } = {}) {
  const explicitFeedUrl = (env.ARSENAL_UPDATE_FEED_URL || '').trim();
  const explicitRepo = (env.ARSENAL_UPDATE_REPO || '').trim();

  let owner = DEFAULT_OWNER;
  let repo = DEFAULT_REPO;
  const publishList = Array.isArray(pkg?.build?.publish)
    ? pkg.build.publish
    : pkg?.build?.publish
      ? [pkg.build.publish]
      : [];
  const gh = publishList.find(entry => entry && entry.provider === 'github' && entry.owner && entry.repo);
  if (gh) {
    owner = gh.owner;
    repo = gh.repo;
  }
  if (explicitRepo && explicitRepo.includes('/')) {
    const [o, r] = explicitRepo.split('/');
    if (o && r) {
      owner = o.trim();
      repo = r.trim();
    }
  }

  const allowLocalHttp = Boolean(explicitFeedUrl);
  const feedUrl = explicitFeedUrl || `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  return { owner, repo, feedUrl, allowLocalHttp };
}

async function fetchReleaseWithGh(feedUrl, env, execGh) {
  const endpoint = /^https:\/\/api\.github\.com\/(repos\/[\w-]+\/[\w.-]+\/releases\/latest)$/.exec(feedUrl)?.[1];
  if (!endpoint || new URL(feedUrl).pathname !== `/${endpoint}`) return null;

  let stdout;
  try {
    ({ stdout } = await execGh('gh', [
      'api', '--hostname', 'github.com', '--include', '--header', `Accept: ${GITHUB_ACCEPT}`, endpoint,
    ], {
      env: { ...env, GH_PROMPT_DISABLED: '1', GH_FORCE_TTY: '' },
      windowsHide: true,
      timeout: 10_000,
    }));
  } catch (error) {
    // gh exits with an error on HTTP failures, even when it prints a response.
    if (error.code !== 1) return null;
    stdout = error.stdout;
  }

  const status = Number(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/.exec(stdout || '')?.[1]);
  if (!status || status === 401) return null;

  const body = stdout.replace(/^[\s\S]*?\r?\n\r?\n/, '');
  return { status, ok: status >= 200 && status < 300, json: async () => JSON.parse(body) };
}

/**
 * @param {{
 *   currentVersion?: string,
 *   userDataDir: string,
 *   pkg?: any,
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   fetchImpl?: typeof fetch,
 *   execGh?: typeof exec,
 *   spawnImpl?: typeof spawn,
 *   quitApp?: () => void,
 *   onStateChange?: (state: any) => void,
 *   isPackaged?: boolean,
 *   homeDir?: string,
 *   currentPid?: number,
 * }} options
 */
function createUpdaterService({
  currentVersion = undefined,
  userDataDir,
  pkg = undefined,
  platform = process.platform,
  env = process.env,
  fetchImpl = globalThis.fetch,
  execGh = exec,
  spawnImpl = spawn,
  quitApp = () => {},
  onStateChange = () => {},
  isPackaged = false,
  homeDir = os.homedir(),
  currentPid = process.pid,
}) {
  const feed = resolveFeedConfig({ pkg, env });
  const installEnv = detectInstallEnvironment({ platform, env, homeDir });
  const updatesRoot = path.join(userDataDir, 'updates');

  /** @type {any} */
  let state = {
    status: 'idle',
    currentVersion: String(currentVersion || pkg?.version || '0.0.0'),
    availableVersion: null,
    releaseName: null,
    releaseNotes: null,
    releaseUrl: null,
    publishedAt: null,
    asset: null,
    downloadedFilePath: null,
    progress: null,
    error: null,
    lastCheckedAt: null,
    supported: installEnv.supported,
    installMode: installEnv.mode,
  };

  let latestAssets = [];
  let activeDownloadAbort = null;
  let checkInFlight = null;
  let startupTimer = null;
  let periodicTimer = null;

  function setState(patch) {
    state = { ...state, ...patch };
    try {
      onStateChange({ ...state });
    } catch {
      // ignore listener errors
    }
    return { ...state };
  }

  function getState() {
    return { ...state };
  }

  async function resolveExpectedChecksum(assetName) {
    const checksumAsset = latestAssets.find(a => a && path.basename(String(a.name || '')) === 'SHA256SUMS.txt');
    if (checksumAsset && isAllowedUrl(checksumAsset.browser_download_url, feed.allowLocalHttp)) {
      try {
        const res = await fetchImpl(checksumAsset.browser_download_url, {
          headers: { 'User-Agent': `agent-arsenal/${state.currentVersion}` },
        });
        if (res.ok) {
          const parsed = parseSha256Sums(await res.text(), assetName);
          if (parsed) return parsed;
        }
      } catch {
        // fallback below
      }
    }

    const ymlName = platform === 'win32' ? 'latest.yml' : 'latest-linux.yml';
    const ymlAsset = latestAssets.find(a => a && path.basename(String(a.name || '')) === ymlName);
    if (ymlAsset && isAllowedUrl(ymlAsset.browser_download_url, feed.allowLocalHttp)) {
      try {
        const res = await fetchImpl(ymlAsset.browser_download_url, {
          headers: { 'User-Agent': `agent-arsenal/${state.currentVersion}` },
        });
        if (res.ok) {
          const parsed = parseElectronBuilderYmlChecksum(await res.text(), assetName);
          if (parsed) return parsed;
        }
      } catch {
        // ignore optional yml
      }
    }

    return null;
  }

  async function checkForUpdates({ manual = false } = {}) {
    if (checkInFlight) return checkInFlight;
    if (state.status === 'downloading' || state.status === 'installing') {
      return getState();
    }

    checkInFlight = (async () => {
      const previous = { ...state };
      setState({
        status: 'checking',
        error: null,
      });

      try {
        if (!isAllowedUrl(feed.feedUrl, feed.allowLocalHttp)) {
          throw new Error('URL de atualização inválida.');
        }

        const response = await fetchReleaseWithGh(feed.feedUrl, env, execGh) ?? await fetchImpl(feed.feedUrl, {
          headers: {
            Accept: GITHUB_ACCEPT,
            'User-Agent': `agent-arsenal/${state.currentVersion}`,
          },
        });

        if (response.status === 404) {
          return setState({
            status: 'up-to-date',
            availableVersion: null,
            releaseName: null,
            releaseNotes: null,
            releaseUrl: null,
            publishedAt: null,
            asset: null,
            downloadedFilePath: null,
            progress: null,
            error: null,
            lastCheckedAt: new Date().toISOString(),
          });
        }

        if (!response.ok) {
          throw new Error(`Falha ao consultar atualizações no GitHub (HTTP ${response.status}).`);
        }

        const release = /** @type {any} */ (await response.json());
        const tagVersion = parseVersion(release.tag_name || release.name || '');
        if (!tagVersion) {
          throw new Error('A release retornada pelo GitHub não possui uma versão válida.');
        }

        const checkedAt = new Date().toISOString();
        if (compareVersions(tagVersion.normalized, state.currentVersion) <= 0) {
          latestAssets = [];
          return setState({
            status: 'up-to-date',
            availableVersion: null,
            releaseName: null,
            releaseNotes: null,
            releaseUrl: release.html_url || null,
            publishedAt: release.published_at || null,
            asset: null,
            downloadedFilePath: null,
            progress: null,
            error: null,
            lastCheckedAt: checkedAt,
          });
        }

        latestAssets = Array.isArray(release.assets) ? release.assets : [];
        const selectedAsset = selectReleaseAsset(latestAssets, {
          platform,
          mode: installEnv.mode,
        });

        const alreadyDownloaded = previous.status === 'downloaded'
          && previous.availableVersion === tagVersion.normalized
          && previous.downloadedFilePath
          && fs.existsSync(previous.downloadedFilePath);

        return setState({
          status: alreadyDownloaded ? 'downloaded' : 'available',
          availableVersion: tagVersion.normalized,
          releaseName: release.name || `v${tagVersion.normalized}`,
          releaseNotes: typeof release.body === 'string' ? release.body : '',
          releaseUrl: release.html_url || `https://github.com/${feed.owner}/${feed.repo}/releases/latest`,
          publishedAt: release.published_at || null,
          asset: selectedAsset,
          downloadedFilePath: alreadyDownloaded ? previous.downloadedFilePath : null,
          progress: alreadyDownloaded ? previous.progress : null,
          error: null,
          lastCheckedAt: checkedAt,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!manual && previous.status === 'idle') {
          return setState({
            status: 'idle',
            error: null,
            lastCheckedAt: new Date().toISOString(),
          });
        }
        return setState({
          status: 'error',
          error: message,
          lastCheckedAt: new Date().toISOString(),
        });
      } finally {
        checkInFlight = null;
      }
    })();

    return checkInFlight;
  }

  async function downloadUpdate() {
    if (state.status === 'downloading') return getState();
    if (state.status === 'downloaded' && state.downloadedFilePath && fs.existsSync(state.downloadedFilePath)) {
      return getState();
    }
    if (!state.availableVersion) {
      await checkForUpdates({ manual: true });
    }
    if (!state.availableVersion) {
      return getState();
    }
    if (!state.asset) {
      return setState({
        status: 'error',
        error: `Nenhum instalador compatível com ${platform === 'win32' ? 'Windows' : 'Linux'} foi encontrado nesta release.`,
      });
    }
    if (!isAllowedUrl(state.asset.downloadUrl, feed.allowLocalHttp)) {
      return setState({
        status: 'error',
        error: 'URL de download do instalador não permitida.',
      });
    }

    const versionDir = path.join(updatesRoot, state.availableVersion);
    await fs.promises.mkdir(versionDir, { recursive: true });
    const safeName = path.basename(state.asset.name);
    const destPath = path.join(versionDir, safeName);
    const tmpPath = `${destPath}.part.${currentPid}`;

    const abortController = new AbortController();
    activeDownloadAbort = abortController;

    setState({
      status: 'downloading',
      error: null,
      downloadedFilePath: null,
      progress: {
        bytesTransferred: 0,
        totalBytes: state.asset.size || 0,
        percent: 0,
      },
    });

    try {
      const response = await fetchImpl(state.asset.downloadUrl, {
        headers: { 'User-Agent': `agent-arsenal/${state.currentVersion}` },
        signal: abortController.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`Falha ao baixar o instalador (HTTP ${response.status}).`);
      }

      const headerLength = Number(response.headers.get('content-length') || 0);
      const totalBytes = headerLength || state.asset.size || 0;
      let bytesTransferred = 0;
      let lastEmitAt = 0;

      const outStream = fs.createWriteStream(tmpPath);
      const reader = response.body.getReader();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || !value.byteLength) continue;
          const chunk = Buffer.from(value);
          if (!outStream.write(chunk)) {
            await new Promise((resolve, reject) => {
              outStream.once('drain', () => resolve(undefined));
              outStream.once('error', reject);
            });
          }
          bytesTransferred += chunk.byteLength;
          const now = Date.now();
          if (now - lastEmitAt >= 120 || (totalBytes > 0 && bytesTransferred >= totalBytes)) {
            lastEmitAt = now;
            const percent = totalBytes > 0
              ? Math.min(100, Math.round((bytesTransferred / totalBytes) * 100))
              : 0;
            setState({
              progress: { bytesTransferred, totalBytes, percent },
            });
          }
        }
        await new Promise((resolve, reject) => {
          outStream.once('error', reject);
          outStream.end(() => resolve(undefined));
        });
      } catch (streamError) {
        outStream.destroy();
        throw streamError;
      }

      const checksumSpec = await resolveExpectedChecksum(safeName);
      await verifyDownloadedChecksum(tmpPath, checksumSpec);

      await fs.promises.rm(destPath, { force: true });
      await fs.promises.rename(tmpPath, destPath);
      if (platform === 'linux') {
        await fs.promises.chmod(destPath, 0o755).catch(() => {});
      }

      return setState({
        status: 'downloaded',
        downloadedFilePath: destPath,
        progress: {
          bytesTransferred,
          totalBytes: totalBytes || bytesTransferred,
          percent: 100,
        },
        error: null,
      });
    } catch (error) {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
      if (abortController.signal.aborted) {
        return setState({
          status: 'available',
          progress: null,
          error: null,
        });
      }
      return setState({
        status: 'error',
        progress: null,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (activeDownloadAbort === abortController) {
        activeDownloadAbort = null;
      }
    }
  }

  function cancelDownload() {
    if (activeDownloadAbort) {
      activeDownloadAbort.abort();
      activeDownloadAbort = null;
    }
    if (state.status === 'downloading') {
      return setState({
        status: state.availableVersion ? 'available' : 'idle',
        progress: null,
        error: null,
      });
    }
    return getState();
  }

  async function installUpdate() {
    if (state.status !== 'downloaded' || !state.downloadedFilePath || !fs.existsSync(state.downloadedFilePath)) {
      throw new Error('Nenhuma atualização baixada pronta para instalação.');
    }

    const installerPath = state.downloadedFilePath;
    const assetKind = state.asset?.kind || installEnv.mode;

    setState({ status: 'installing', error: null });

    try {
      if (platform === 'win32') {
        const child = spawnImpl(installerPath, ['/S', '--force-run'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref?.();
        quitApp();
        return getState();
      }

      if (platform === 'linux') {
        if (assetKind === 'linux-appimage' && installEnv.appImagePath) {
          const targetAppImage = installEnv.appImagePath;
          const stagedPath = `${targetAppImage}.new.${currentPid}`;
          await fs.promises.copyFile(installerPath, stagedPath);
          await fs.promises.chmod(stagedPath, 0o755);
          await fs.promises.rename(stagedPath, targetAppImage);
          await fs.promises.rm(installerPath, { force: true }).catch(() => {});
          const child = spawnImpl(targetAppImage, [], {
            detached: true,
            stdio: 'ignore',
            env: { ...env },
          });
          child.unref?.();
          quitApp();
          return getState();
        }

        const helperPath = path.join(path.dirname(installerPath), `apply-update-${currentPid}.sh`);
        const helperScript = buildLinuxRunHelperScript({
          pid: currentPid,
          installerPath,
          installDir: installEnv.manifest?.installDir || null,
          systemInstall: Boolean(installEnv.manifest?.systemInstall),
          scriptPath: helperPath,
        });
        await fs.promises.writeFile(helperPath, helperScript, { encoding: 'utf8', mode: 0o755 });
        await fs.promises.chmod(helperPath, 0o755).catch(() => {});

        const child = spawnImpl('bash', [helperPath], {
          detached: true,
          stdio: 'ignore',
          env: { ...env },
        });
        child.unref?.();
        quitApp();
        return getState();
      }

      throw new Error(`Instalação automática não suportada nesta plataforma (${platform}).`);
    } catch (error) {
      setState({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  function startAutoCheck({
    startupDelayMs = Number(env.ARSENAL_AUTO_CHECK_DELAY_MS || DEFAULT_STARTUP_DELAY_MS),
    intervalMs = DEFAULT_CHECK_INTERVAL_MS,
  } = {}) {
    if (env.ARSENAL_DISABLE_AUTO_UPDATE === '1') return;
    if (!isPackaged && !env.ARSENAL_UPDATE_FEED_URL) return;
    stopAutoCheck();

    const safeDelay = Number.isFinite(startupDelayMs) && startupDelayMs >= 0 ? startupDelayMs : DEFAULT_STARTUP_DELAY_MS;
    startupTimer = setTimeout(() => {
      startupTimer = null;
      void checkForUpdates({ manual: false });
    }, safeDelay);
    startupTimer.unref?.();

    if (Number.isFinite(intervalMs) && intervalMs > 0) {
      periodicTimer = setInterval(() => {
        void checkForUpdates({ manual: false });
      }, intervalMs);
      periodicTimer.unref?.();
    }
  }

  function stopAutoCheck() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
  }

  return {
    getState,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    installUpdate,
    startAutoCheck,
    stopAutoCheck,
  };
}

module.exports = {
  parseVersion,
  compareVersions,
  isAllowedUrl,
  readLinuxManifest,
  detectInstallEnvironment,
  selectReleaseAsset,
  parseSha256Sums,
  parseElectronBuilderYmlChecksum,
  verifyDownloadedChecksum,
  buildLinuxRunHelperScript,
  resolveFeedConfig,
  createUpdaterService,
};
