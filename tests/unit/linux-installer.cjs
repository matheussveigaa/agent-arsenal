const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  PAYLOAD_MARKER,
  buildLinuxInstaller,
  renderInstallerHeader,
} = require('../../scripts/build-linux-installer.cjs');

const rootDir = path.join(__dirname, '../..');
const pkg = require('../../package.json');
const templatePath = path.join(rootDir, 'scripts', 'install-linux.sh');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-linux-inst-'));
}

function detectLinuxRunner() {
  if (process.platform === 'linux') {
    return {
      kind: 'native',
      run(script) {
        return spawnSync('bash', ['-s'], { input: script, encoding: 'utf8', timeout: 60_000 });
      },
      toLinuxPath(winOrPosixPath) {
        return winOrPosixPath;
      },
    };
  }

  if (process.platform === 'win32') {
    const probe = spawnSync('wsl', ['-e', 'bash', '-c', 'echo ok'], { encoding: 'utf8', timeout: 10_000 });
    if (probe.status === 0 && (probe.stdout || '').trim() === 'ok') {
      return {
        kind: 'wsl',
        run(script) {
          return spawnSync('wsl', ['-e', 'bash', '-s'], { input: script, encoding: 'utf8', timeout: 60_000 });
        },
        toLinuxPath(winPath) {
          const normalized = path.resolve(winPath).replace(/\\/g, '/');
          const match = /^([A-Za-z]):\/(.*)$/.exec(normalized);
          if (!match) return normalized;
          return `/mnt/${match[1].toLowerCase()}/${match[2]}`;
        },
      };
    }
  }

  return null;
}

const linuxRunner = detectLinuxRunner();

test('install-linux.sh tem formato LF, marcador de payload e scripts configurados no package.json', () => {
  const script = fs.readFileSync(templatePath, 'utf8');
  assert.equal(script.includes('\r'), false, 'scripts/install-linux.sh deve usar finais de linha LF');
  assert.ok(script.startsWith('#!/usr/bin/env bash\n'));
  assert.ok(script.includes(PAYLOAD_MARKER));
  assert.ok(script.includes(`INSTALLER_VERSION="${pkg.version}"`));
  assert.match(pkg.scripts['dist:linux'], /build-linux-installer\.cjs/);
  assert.equal(pkg.scripts['dist:linux:installer'], 'node scripts/build-linux-installer.cjs');
});

test('buildLinuxInstaller empacota .run com SHA-256 exato, copia install-linux.sh e remove versões antigas', async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const outDir = path.join(dir, 'release');
  fs.mkdirSync(outDir, { recursive: true });

  // Versão antiga que deve ser removida
  const stalePath = path.join(outDir, 'Agent Arsenal Setup 0.5.13.run');
  fs.writeFileSync(stalePath, 'old-installer');

  // AppImage falso com bytes binários incluindo NUL bytes
  const appImagePath = path.join(outDir, 'Agent Arsenal-0.5.14.AppImage');
  const fakePayload = Buffer.concat([
    Buffer.from('#!/usr/bin/env bash\necho ok\n', 'utf8'),
    Buffer.from([0x00, 0x01, 0x02, 0x7f, 0x45, 0x4c, 0x46, 0x00, 0xff]),
    crypto.randomBytes(4096),
  ]);
  fs.writeFileSync(appImagePath, fakePayload);

  const result = await buildLinuxInstaller({
    rootDir,
    outputDir: outDir,
    appImagePath,
    version: '0.5.14',
    productName: 'Agent Arsenal',
  });

  const expectedSha = crypto.createHash('sha256').update(fakePayload).digest('hex');
  assert.equal(result.payloadSize, fakePayload.length);
  assert.equal(result.payloadSha256, expectedSha);
  assert.deepEqual(result.removed, ['Agent Arsenal Setup 0.5.13.run']);
  assert.equal(fs.existsSync(stalePath), false);
  assert.equal(fs.existsSync(result.runFilePath), true);
  assert.equal(fs.existsSync(result.standalonePath), true);

  const runBytes = fs.readFileSync(result.runFilePath);
  const extractedPayload = runBytes.subarray(runBytes.length - fakePayload.length);
  assert.equal(Buffer.compare(extractedPayload, fakePayload), 0);

  const headerText = runBytes.subarray(0, runBytes.length - fakePayload.length).toString('utf8');
  assert.equal(headerText.includes('\r'), false);
  assert.ok(headerText.includes(`BUNDLED_APPIMAGE_VERSION="0.5.14"`));
  assert.ok(headerText.includes(`BUNDLED_APPIMAGE_SHA256="${expectedSha}"`));
  assert.ok(headerText.includes(`BUNDLED_APPIMAGE_SIZE="${fakePayload.length}"`));
  assert.ok(headerText.endsWith(`${PAYLOAD_MARKER}\n`));

  const standaloneText = fs.readFileSync(result.standalonePath, 'utf8');
  assert.equal(standaloneText.includes('\r'), false);
  assert.ok(standaloneText.includes('BUNDLED_APPIMAGE_SIZE=""'));

  const rendered = renderInstallerHeader(fs.readFileSync(templatePath, 'utf8'), {
    version: '9.9.9',
    sha256: 'abc123',
    size: 42,
  });
  assert.ok(rendered.includes('INSTALLER_VERSION="9.9.9"'));
  assert.ok(rendered.includes('BUNDLED_APPIMAGE_VERSION="9.9.9"'));
});

test('fluxo Linux real: .run instala, verifica SHA-256, executa wrapper, atualiza, desinstala e suporta GUI zenity e espaços no caminho', async t => {
  if (!linuxRunner) {
    t.skip('Ambiente Linux/WSL indisponível nesta máquina.');
    return;
  }

  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const outDir = path.join(dir, 'release');
  fs.mkdirSync(outDir, { recursive: true });

  const iconBytes = fs.readFileSync(path.join(rootDir, 'resources', 'icon-512.png'));
  const iconB64 = iconBytes.toString('base64');

  function createMockAppImage(version, fileName) {
    const filePath = path.join(outDir, fileName);
    const script = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'if [ "${1:-}" = "--appimage-extract" ]; then',
      '  mkdir -p squashfs-root',
      `  printf '%s' '${iconB64}' | base64 -d > squashfs-root/agent-arsenal.png`,
      '  cat <<DESKTOP > squashfs-root/agent-arsenal.desktop',
      '[Desktop Entry]',
      'Name=Agent Arsenal',
      `X-AppImage-Version=${version}`,
      'DESKTOP',
      '  exit 0',
      'fi',
      'printf "VERSION=%s\\n" "' + version + '"',
      'printf "FUSE_FALLBACK=%s\\n" "${APPIMAGE_EXTRACT_AND_RUN:-}"',
      'printf "ARGS=%s\\n" "$*"',
      'printf "PATH_HAS_LOCAL_BIN=%s\\n" "$(case ":$PATH:" in *":$HOME/.local/bin:"*) echo yes ;; *) echo no ;; esac)"',
      '',
    ].join('\n');
    // Inclui um comentário binário após exit 0 para exercitar payload binário real
    const content = Buffer.concat([
      Buffer.from(script + 'exit 0\n# BINARY\n', 'utf8'),
      Buffer.from([0x00, 0x7f, 0x45, 0x4c, 0x46, 0x00, 0xde, 0xad, 0xbe, 0xef]),
    ]);
    fs.writeFileSync(filePath, content, { mode: 0o755 });
    return filePath;
  }

  const appImageV1 = createMockAppImage('0.5.14', 'Agent Arsenal-0.5.14.AppImage');
  const appImageV2 = createMockAppImage('0.5.15', 'Agent Arsenal-0.5.15.AppImage');

  const built = await buildLinuxInstaller({
    rootDir,
    outputDir: outDir,
    appImagePath: appImageV1,
    version: '0.5.14',
    productName: 'Agent Arsenal',
  });

  // Cria também um .run corrompido (1 byte alterado no final)
  const corruptedRunPath = path.join(outDir, 'Agent Arsenal Setup 0.5.14-corrupt.run');
  const corruptedBuf = Buffer.from(fs.readFileSync(built.runFilePath));
  corruptedBuf[corruptedBuf.length - 1] ^= 0xff;
  fs.writeFileSync(corruptedRunPath, corruptedBuf);

  const linuxRunPath = linuxRunner.toLinuxPath(built.runFilePath);
  const linuxCorruptPath = linuxRunner.toLinuxPath(corruptedRunPath);
  const linuxStandalonePath = linuxRunner.toLinuxPath(built.standalonePath);
  const linuxAppV2Path = linuxRunner.toLinuxPath(appImageV2);

  const bashTest = `
set -euo pipefail

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

export HOME="$TMP_ROOT/home"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_CONFIG_HOME="$HOME/.config"
mkdir -p "$HOME/Desktop" "$XDG_CONFIG_HOME/Agent Arsenal"
printf '{"saved":true}' > "$XDG_CONFIG_HOME/Agent Arsenal/state.json"

# 1) Sintaxe válida do script
bash -n "${linuxStandalonePath}"

# 2) Instalação via .run em modo não interativo (--yes) sem precisar de chmod +x
bash "${linuxRunPath}" --yes

INSTALL_DIR="$XDG_DATA_HOME/agent-arsenal"
test -x "$INSTALL_DIR/Agent-Arsenal.AppImage"
test -x "$INSTALL_DIR/agent-arsenal"
test -x "$INSTALL_DIR/uninstall.sh"
test -f "$XDG_DATA_HOME/icons/hicolor/512x512/apps/agent-arsenal.png"
test -f "$XDG_DATA_HOME/applications/agent-arsenal.desktop"
test -x "$HOME/Desktop/Agent Arsenal.desktop"
test -L "$HOME/.local/bin/agent-arsenal"
test -L "$HOME/.local/bin/agent-arsenal-uninstall"
test "$(cat "$INSTALL_DIR/version")" = "0.5.14"

grep -q 'StartupWMClass=Agent Arsenal' "$XDG_DATA_HOME/applications/agent-arsenal.desktop"
grep -q 'X-AppImage-Version=0.5.14' "$XDG_DATA_HOME/applications/agent-arsenal.desktop"
grep -q '^\\[Desktop Action Uninstall\\]' "$XDG_DATA_HOME/applications/agent-arsenal.desktop"

# Execução pelo comando instalado (verifica --no-sandbox, argumentos e PATH)
RUN_OUT="$("$HOME/.local/bin/agent-arsenal" --demo-flag hello)"
printf '%s\n' "$RUN_OUT" | grep -q '^VERSION=0.5.14$'
printf '%s\n' "$RUN_OUT" | grep -q '^ARGS=--no-sandbox --demo-flag hello$'
printf '%s\n' "$RUN_OUT" | grep -q '^PATH_HAS_LOCAL_BIN=yes$'

# 3) Payload corrompido deve falhar na checagem SHA-256
if bash "${linuxCorruptPath}" --yes --dir "$TMP_ROOT/corrupt-dest" >/dev/null 2>&1; then
  echo "Esperava falha de SHA-256 no instalador corrompido" >&2
  exit 1
fi

# 4) Atualização via script standalone para 0.5.15 removendo atalho da Área de Trabalho
bash "${linuxStandalonePath}" --yes --no-desktop --appimage "${linuxAppV2Path}"
test "$(cat "$INSTALL_DIR/version")" = "0.5.15"
test ! -e "$HOME/Desktop/Agent Arsenal.desktop"
test -f "$XDG_CONFIG_HOME/Agent Arsenal/state.json"

RUN_OUT_V2="$("$HOME/.local/bin/agent-arsenal")"
printf '%s\n' "$RUN_OUT_V2" | grep -q '^VERSION=0.5.15$'

# 5) Desinstalação preserva dados do usuário
"$HOME/.local/bin/agent-arsenal-uninstall" --yes
test ! -d "$INSTALL_DIR"
test ! -e "$XDG_DATA_HOME/applications/agent-arsenal.desktop"
test ! -e "$XDG_DATA_HOME/icons/hicolor/512x512/apps/agent-arsenal.png"
test ! -L "$HOME/.local/bin/agent-arsenal"
test ! -L "$HOME/.local/bin/agent-arsenal-uninstall"
test -f "$XDG_CONFIG_HOME/Agent Arsenal/state.json"

# 6) Instalação com espaços no caminho customizado (--dir) + desinstalação com --purge-data
SPACE_DIR="$HOME/Meus Programas/Agent Arsenal App"
bash "${linuxRunPath}" --yes --dir "$SPACE_DIR"
test -x "$SPACE_DIR/agent-arsenal"
grep -q 'Meus Programas/Agent Arsenal App/agent-arsenal' "$XDG_DATA_HOME/applications/agent-arsenal.desktop"
RUN_SPACE_OUT="$("$HOME/.local/bin/agent-arsenal" --space-test)"
printf '%s\n' "$RUN_SPACE_OUT" | grep -q '^ARGS=--no-sandbox --space-test$'

bash "${linuxStandalonePath}" --uninstall --yes --purge-data --dir "$SPACE_DIR"
test ! -d "$SPACE_DIR"
test ! -d "$XDG_CONFIG_HOME/Agent Arsenal"

# 7) Fluxo GUI com mock de zenity
MOCK_BIN="$TMP_ROOT/mock-bin"
mkdir -p "$MOCK_BIN"
cat <<'ZENITY' > "$MOCK_BIN/zenity"
#!/usr/bin/env bash
case "$1" in
  --question) exit 0 ;;
  --list)
    printf 'menu|desktop|bin\n'
    exit 0
    ;;
  --progress)
    cat >/dev/null
    exit 0
    ;;
  --info) exit 0 ;;
  --error) exit 0 ;;
  *) exit 0 ;;
esac
ZENITY
chmod +x "$MOCK_BIN/zenity"

DISPLAY=:99 PATH="$MOCK_BIN:$PATH" bash "${linuxRunPath}" --gui
test -x "$INSTALL_DIR/Agent-Arsenal.AppImage"
test -f "$XDG_DATA_HOME/applications/agent-arsenal.desktop"
test -x "$HOME/Desktop/Agent Arsenal.desktop"
"$HOME/.local/bin/agent-arsenal-uninstall" --yes
test ! -d "$INSTALL_DIR"

# 8) Auto-descoberta do AppImage mais recente na pasta atual + fluxo GUI kdialog
AUTO_DIR="$TMP_ROOT/auto-find"
mkdir -p "$AUTO_DIR"
cp "${linuxStandalonePath}" "$AUTO_DIR/install-linux.sh"
cp "${linuxAppV2Path}" "$AUTO_DIR/Agent Arsenal-0.5.15.AppImage"
(cd "$AUTO_DIR" && bash ./install-linux.sh --yes)
test "$(cat "$INSTALL_DIR/version")" = "0.5.15"
"$HOME/.local/bin/agent-arsenal-uninstall" --yes
test ! -d "$INSTALL_DIR"

KDIALOG_BIN="$TMP_ROOT/mock-kdialog"
mkdir -p "$KDIALOG_BIN"
cat <<'KDIALOG' > "$KDIALOG_BIN/kdialog"
#!/usr/bin/env bash
exit 0
KDIALOG
chmod +x "$KDIALOG_BIN/kdialog"
DISPLAY=:99 PATH="$KDIALOG_BIN:/usr/bin:/bin" bash "${linuxRunPath}" --gui --no-launch
test -x "$INSTALL_DIR/Agent-Arsenal.AppImage"
"$HOME/.local/bin/agent-arsenal-uninstall" --yes
test ! -d "$INSTALL_DIR"

echo "ALL_LINUX_INSTALLER_CHECKS_OK"
`;

  const result = linuxRunner.run(bashTest);
  assert.equal(
    result.status,
    0,
    `Falha na suíte Linux (${linuxRunner.kind}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
  );
  assert.match(result.stdout, /ALL_LINUX_INSTALLER_CHECKS_OK/);
});
