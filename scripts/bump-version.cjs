const fs = require('node:fs');
const path = require('node:path');

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

function parseSemver(version) {
  const match = SEMVER_RE.exec(String(version || '').trim().replace(/^v/i, ''));
  if (!match) {
    throw new Error(`Versão semver inválida: "${version}"`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

function nextVersion(current, kind = 'patch', explicit = null) {
  if (explicit) {
    const parsed = parseSemver(explicit);
    return `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease ? `-${parsed.prerelease}` : ''}`;
  }
  const parsed = parseSemver(current);
  if (kind === 'major') return `${parsed.major + 1}.0.0`;
  if (kind === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`;
  if (kind === 'patch') return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
  throw new Error(`Tipo de incremento inválido: "${kind}". Use patch, minor ou major.`);
}

function updateJsonVersion(filePath, version) {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const data = JSON.parse(raw);
  data.version = version;
  if (data.packages && data.packages[''] && typeof data.packages[''] === 'object') {
    data.packages[''].version = version;
  }
  const formatted = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(filePath, eol === '\r\n' ? formatted.replace(/\n/g, '\r\n') : formatted, 'utf8');
  return true;
}

function updateLinuxInstallerVersion(filePath, version) {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const pattern = /^INSTALLER_VERSION="[^"]*"$/m;
  if (!pattern.test(raw)) {
    throw new Error(`INSTALLER_VERSION não encontrado em ${filePath}`);
  }
  const updated = raw.replace(pattern, `INSTALLER_VERSION="${version}"`);
  fs.writeFileSync(filePath, updated, 'utf8');
  return true;
}

function bumpProjectVersion(options = {}) {
  const rootDir = options.rootDir ?? path.join(__dirname, '..');
  const pkgPath = path.join(rootDir, 'package.json');
  const lockPath = path.join(rootDir, 'package-lock.json');
  const linuxScriptPath = path.join(rootDir, 'scripts', 'install-linux.sh');

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const previous = pkg.version;
  const version = nextVersion(previous, options.kind || 'patch', options.explicit || null);

  if (options.dryRun) {
    return { previous, version, updatedFiles: [], dryRun: true };
  }

  const updatedFiles = [];
  if (updateJsonVersion(pkgPath, version)) updatedFiles.push(pkgPath);
  if (updateJsonVersion(lockPath, version)) updatedFiles.push(lockPath);
  if (updateLinuxInstallerVersion(linuxScriptPath, version)) updatedFiles.push(linuxScriptPath);

  return { previous, version, updatedFiles, dryRun: false };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let kind = 'patch';
  let explicit = null;
  let dryRun = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === 'patch' || arg === 'minor' || arg === 'major') {
      kind = arg;
    } else if (arg === '--set' && args[i + 1]) {
      explicit = args[++i];
    } else if (arg.startsWith('--set=')) {
      explicit = arg.slice('--set='.length);
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '-h' || arg === '--help') {
      console.log('Uso: node scripts/bump-version.cjs [patch|minor|major] [--set X.Y.Z] [--dry-run]');
      process.exit(0);
    } else {
      console.error(`Argumento desconhecido: ${arg}`);
      process.exit(1);
    }
  }

  try {
    const result = bumpProjectVersion({ kind, explicit, dryRun });
    if (dryRun) {
      console.log(`[dry-run] Versão: ${result.previous} -> ${result.version}`);
    } else {
      console.log(`Versão atualizada: ${result.previous} -> ${result.version}`);
      for (const file of result.updatedFiles) {
        console.log(`  - ${path.relative(process.cwd(), file)}`);
      }
    }
  } catch (error) {
    console.error(`Falha ao incrementar versão: ${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  parseSemver,
  nextVersion,
  bumpProjectVersion,
};
