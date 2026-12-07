const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const PAYLOAD_MARKER = '# __AGENT_ARSENAL_APPIMAGE_PAYLOAD_BELOW__';

function normalizeLf(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function escapeDoubleQuotedShell(value) {
  return String(value).replace(/[\\"$`]/g, '\\$&');
}

function replaceShellVar(source, name, value) {
  const pattern = new RegExp(`^${name}="[^"]*"$`, 'm');
  if (!pattern.test(source)) {
    throw new Error(`Variável ${name} não encontrada no template do instalador Linux.`);
  }
  return source.replace(pattern, `${name}="${escapeDoubleQuotedShell(value)}"`);
}

function renderStandaloneScript(template, version) {
  const normalized = normalizeLf(template);
  return replaceShellVar(normalized, 'INSTALLER_VERSION', version);
}

function renderInstallerHeader(template, { version, sha256, size }) {
  let content = renderStandaloneScript(template, version);
  content = replaceShellVar(content, 'BUNDLED_APPIMAGE_VERSION', version);
  content = replaceShellVar(content, 'BUNDLED_APPIMAGE_SHA256', sha256);
  content = replaceShellVar(content, 'BUNDLED_APPIMAGE_SIZE', String(size));

  const markerIndex = content.lastIndexOf(PAYLOAD_MARKER);
  if (markerIndex === -1) {
    throw new Error(`Marcador ${PAYLOAD_MARKER} não encontrado no template do instalador Linux.`);
  }
  return `${content.slice(0, markerIndex + PAYLOAD_MARKER.length)}\n`;
}

async function computeFileDigest(filePath) {
  const stat = await fs.promises.stat(filePath);
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return {
    size: stat.size,
    sha256: hash.digest('hex'),
  };
}

function findAppImage(outputDir, productName, version) {
  const expected = path.join(outputDir, `${productName}-${version}.AppImage`);
  if (fs.existsSync(expected)) return expected;

  if (!fs.existsSync(outputDir)) {
    throw new Error(`Diretório de saída não encontrado: ${outputDir}`);
  }

  const candidates = fs.readdirSync(outputDir)
    .filter(name => name.endsWith('.AppImage'))
    .sort();
  if (!candidates.length) {
    throw new Error(`Nenhum arquivo .AppImage encontrado em ${outputDir}.`);
  }
  return path.join(outputDir, candidates[candidates.length - 1]);
}

function removeStaleRunInstallers(outputDir, productName, keepFileName) {
  if (!fs.existsSync(outputDir)) return [];
  const prefix = `${productName} Setup `;
  const removed = [];
  for (const name of fs.readdirSync(outputDir)) {
    if (name.startsWith(prefix) && name.endsWith('.run') && name !== keepFileName) {
      fs.unlinkSync(path.join(outputDir, name));
      removed.push(name);
    }
  }
  return removed;
}

async function buildLinuxInstaller(options = {}) {
  const rootDir = options.rootDir ?? path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const productName = options.productName ?? pkg.build?.productName ?? 'Agent Arsenal';
  const version = options.version ?? pkg.version;
  const outputDir = options.outputDir ?? path.join(rootDir, pkg.build?.directories?.output ?? 'release');
  const templatePath = options.templatePath ?? path.join(rootDir, 'scripts', 'install-linux.sh');
  const appImagePath = options.appImagePath ?? findAppImage(outputDir, productName, version);

  if (!fs.existsSync(templatePath)) {
    throw new Error(`Template do instalador não encontrado: ${templatePath}`);
  }
  if (!fs.existsSync(appImagePath)) {
    throw new Error(`AppImage não encontrado: ${appImagePath}`);
  }

  fs.mkdirSync(outputDir, { recursive: true });

  const template = fs.readFileSync(templatePath, 'utf8');
  const { size, sha256 } = await computeFileDigest(appImagePath);
  const header = renderInstallerHeader(template, { version, sha256, size });
  const runFileName = `${productName} Setup ${version}.run`;
  const runFilePath = path.join(outputDir, runFileName);
  const tmpRunPath = `${runFilePath}.tmp.${process.pid}`;

  try {
    const outStream = fs.createWriteStream(tmpRunPath, { mode: 0o755 });
    await new Promise((resolve, reject) => {
      outStream.once('error', reject);
      outStream.write(Buffer.from(header, 'utf8'), err => (err ? reject(err) : resolve()));
    });
    await pipeline(fs.createReadStream(appImagePath), outStream);
    fs.chmodSync(tmpRunPath, 0o755);
    fs.renameSync(tmpRunPath, runFilePath);
  } catch (error) {
    try { fs.unlinkSync(tmpRunPath); } catch {}
    throw error;
  }

  const removed = removeStaleRunInstallers(outputDir, productName, runFileName);

  const standalonePath = path.join(outputDir, 'install-linux.sh');
  fs.writeFileSync(standalonePath, renderStandaloneScript(template, version), { encoding: 'utf8', mode: 0o755 });
  try { fs.chmodSync(standalonePath, 0o755); } catch {}

  const finalStat = fs.statSync(runFilePath);
  return {
    version,
    appImagePath,
    runFilePath,
    standalonePath,
    payloadSize: size,
    payloadSha256: sha256,
    totalSize: finalStat.size,
    removed,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--appimage' && args[i + 1]) {
      options.appImagePath = path.resolve(args[++i]);
    } else if (args[i] === '--output' && args[i + 1]) {
      options.outputDir = path.resolve(args[++i]);
    } else if (args[i] === '--version' && args[i + 1]) {
      options.version = args[++i];
    }
  }

  buildLinuxInstaller(options)
    .then(result => {
      console.log(`Linux installer built: ${result.runFilePath}`);
      console.log(`Standalone script copied: ${result.standalonePath}`);
      console.log(`Payload SHA-256: ${result.payloadSha256} (${result.payloadSize} bytes)`);
      if (result.removed.length) {
        console.log(`Removed old installers: ${result.removed.join(', ')}`);
      }
    })
    .catch(error => {
      console.error(`Failed to build Linux installer: ${error.message}`);
      process.exit(1);
    });
}

module.exports = {
  PAYLOAD_MARKER,
  normalizeLf,
  renderStandaloneScript,
  renderInstallerHeader,
  computeFileDigest,
  findAppImage,
  removeStaleRunInstallers,
  buildLinuxInstaller,
};
