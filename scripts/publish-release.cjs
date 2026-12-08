const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const CHECKSUM_FILENAME = 'SHA256SUMS.txt';

function isReleaseArtifact(fileName, version) {
  if (!fileName || fileName === CHECKSUM_FILENAME) return false;
  if (fileName === 'latest.yml' || fileName === 'latest-linux.yml' || fileName === 'install-linux.sh') {
    return true;
  }
  const hasVersion = !version || fileName.includes(version);
  if (!hasVersion) return false;
  return (
    fileName.endsWith('.exe')
    || fileName.endsWith('.exe.blockmap')
    || fileName.endsWith('.run')
    || fileName.endsWith('.AppImage')
    || fileName.endsWith('.deb')
    || fileName.endsWith('.dmg')
  );
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

function collectReleaseArtifacts(outputDir, version) {
  if (!fs.existsSync(outputDir)) {
    throw new Error(`Diretório de release não encontrado: ${outputDir}`);
  }
  return fs.readdirSync(outputDir)
    .filter(name => {
      const fullPath = path.join(outputDir, name);
      return fs.statSync(fullPath).isFile() && isReleaseArtifact(name, version);
    })
    .sort()
    .map(name => path.join(outputDir, name));
}

async function generateChecksumsFile(outputDir, version) {
  const artifacts = collectReleaseArtifacts(outputDir, version);
  const hashable = artifacts.filter(filePath => {
    const base = path.basename(filePath);
    return !base.endsWith('.yml') && !base.endsWith('.blockmap');
  });

  if (!hashable.length) {
    throw new Error(`Nenhum instalador da versão ${version} encontrado em ${outputDir}.`);
  }

  const lines = [];
  for (const filePath of hashable) {
    const digest = await sha256File(filePath);
    lines.push(`${digest}  ${path.basename(filePath)}`);
  }

  const checksumPath = path.join(outputDir, CHECKSUM_FILENAME);
  fs.writeFileSync(checksumPath, `${lines.join('\n')}\n`, 'utf8');
  return {
    checksumPath,
    entries: lines,
    artifacts: [...artifacts, checksumPath],
  };
}

function resolveGithubRepo(pkg) {
  const publishList = Array.isArray(pkg.build?.publish)
    ? pkg.build.publish
    : pkg.build?.publish
      ? [pkg.build.publish]
      : [];
  const gh = publishList.find(entry => entry && entry.provider === 'github' && entry.owner && entry.repo);
  if (gh) return { owner: gh.owner, repo: gh.repo };
  return { owner: 'matheussveigaa', repo: 'agent-arsenal' };
}

async function githubRequest(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'agent-arsenal-release-publisher',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers || {}),
    },
  });
  return response;
}

async function ensureRelease({ owner, repo, tag, name, body, draft, prerelease, token, apiBase = 'https://api.github.com' }) {
  const existing = await githubRequest(`${apiBase}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`, token);
  if (existing.ok) {
    return existing.json();
  }
  if (existing.status !== 404) {
    throw new Error(`Erro ao consultar release ${tag}: HTTP ${existing.status} ${await existing.text()}`);
  }

  const created = await githubRequest(`${apiBase}/repos/${owner}/${repo}/releases`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      name,
      body,
      draft: Boolean(draft),
      prerelease: Boolean(prerelease),
      generate_release_notes: !body,
    }),
  });
  if (!created.ok) {
    throw new Error(`Erro ao criar release ${tag}: HTTP ${created.status} ${await created.text()}`);
  }
  return created.json();
}

async function uploadReleaseAsset({ release, filePath, token, apiBase = 'https://api.github.com', owner, repo }) {
  const fileName = path.basename(filePath);
  const existingAsset = (release.assets || []).find(asset => asset.name === fileName);
  if (existingAsset) {
    const del = await githubRequest(`${apiBase}/repos/${owner}/${repo}/releases/assets/${existingAsset.id}`, token, {
      method: 'DELETE',
    });
    if (!del.ok && del.status !== 404) {
      throw new Error(`Erro ao substituir asset ${fileName}: HTTP ${del.status}`);
    }
  }

  const uploadBase = String(release.upload_url || '').replace(/\{[^}]*\}$/, '');
  const uploadUrl = `${uploadBase}?name=${encodeURIComponent(fileName)}`;
  const stat = fs.statSync(filePath);
  const content = fs.readFileSync(filePath);
  const contentType = fileName.endsWith('.txt') || fileName.endsWith('.yml') || fileName.endsWith('.sh')
    ? 'text/plain; charset=utf-8'
    : 'application/octet-stream';

  const uploaded = await githubRequest(uploadUrl, token, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(stat.size),
    },
    body: content,
  });
  if (!uploaded.ok) {
    throw new Error(`Erro ao enviar ${fileName}: HTTP ${uploaded.status} ${await uploaded.text()}`);
  }
  return uploaded.json();
}

async function publishRelease(options = {}) {
  const rootDir = options.rootDir ?? path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const version = options.version ?? pkg.version;
  const outputDir = options.outputDir ?? path.join(rootDir, pkg.build?.directories?.output ?? 'release');
  const { owner, repo } = options.repoInfo ?? resolveGithubRepo(pkg);
  const tag = options.tag ?? `v${version}`;

  const { checksumPath, entries, artifacts } = await generateChecksumsFile(outputDir, version);

  if (options.checksumsOnly || options.dryRun) {
    return {
      version,
      tag,
      owner,
      repo,
      checksumPath,
      entries,
      artifacts,
      published: false,
    };
  }

  const token = options.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '';
  if (!token) {
    throw new Error('Defina GITHUB_TOKEN ou GH_TOKEN para publicar os instaladores no GitHub Releases.');
  }

  const apiBase = options.apiBase ?? 'https://api.github.com';
  const release = await ensureRelease({
    owner,
    repo,
    tag,
    name: `${pkg.build?.productName ?? 'Agent Arsenal'} v${version}`,
    body: options.notes || '',
    draft: Boolean(options.draft),
    prerelease: Boolean(options.prerelease),
    token,
    apiBase,
  });

  const uploaded = [];
  for (const filePath of artifacts) {
    const asset = await uploadReleaseAsset({ release, filePath, token, apiBase, owner, repo });
    uploaded.push(asset.name || path.basename(filePath));
  }

  return {
    version,
    tag,
    owner,
    repo,
    checksumPath,
    entries,
    artifacts,
    uploaded,
    releaseUrl: release.html_url,
    published: true,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--checksums-only') options.checksumsOnly = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--draft') options.draft = true;
    else if (arg === '--prerelease') options.prerelease = true;
    else if (arg === '--notes' && args[i + 1]) options.notes = args[++i];
    else if (arg === '--version' && args[i + 1]) options.version = args[++i];
    else if (arg === '--output' && args[i + 1]) options.outputDir = path.resolve(args[++i]);
    else if (arg === '-h' || arg === '--help') {
      console.log('Uso: node scripts/publish-release.cjs [--checksums-only] [--dry-run] [--draft] [--prerelease] [--notes "..."]');
      process.exit(0);
    } else {
      console.error(`Argumento desconhecido: ${arg}`);
      process.exit(1);
    }
  }

  publishRelease(options)
    .then(result => {
      console.log(`Checksums gerados: ${result.checksumPath}`);
      for (const line of result.entries) console.log(`  ${line}`);
      if (result.published) {
        console.log(`Release publicada: ${result.releaseUrl}`);
        console.log(`Assets enviados (${result.uploaded.length}): ${result.uploaded.join(', ')}`);
      }
    })
    .catch(error => {
      console.error(`Falha ao publicar release: ${error.message}`);
      process.exit(1);
    });
}

module.exports = {
  CHECKSUM_FILENAME,
  isReleaseArtifact,
  sha256File,
  collectReleaseArtifacts,
  generateChecksumsFile,
  resolveGithubRepo,
  publishRelease,
};
