#!/usr/bin/env bash
set -euo pipefail

APP_NAME="Agent Arsenal"
APP_SLUG="agent-arsenal"
APP_COMMENT="Desktop multi-harness workspace for local AI CLIs"
APP_WM_CLASS="Agent Arsenal"
INSTALLER_VERSION="0.5.15"

# Populated automatically when packaged as a self-extracting .run installer
BUNDLED_APPIMAGE_VERSION=""
BUNDLED_APPIMAGE_SHA256=""
BUNDLED_APPIMAGE_SIZE=""

SCRIPT_SOURCE="${BASH_SOURCE[0]:-$0}"
SCRIPT_PATH="$(readlink -f "$SCRIPT_SOURCE" 2>/dev/null || printf '%s' "$SCRIPT_SOURCE")"
SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"

MODE="auto"
ASSUME_YES=0
DO_UNINSTALL=0
PURGE_DATA=0
SYSTEM_INSTALL=0
CREATE_MENU=1
CREATE_DESKTOP=1
CREATE_BIN=1
LAUNCH_AFTER=""
CUSTOM_DIR=""
APPIMAGE_ARG=""

TEMP_DIR=""

cleanup() {
  if [ -n "${TEMP_DIR:-}" ] && [ -d "$TEMP_DIR" ]; then
    rm -rf "$TEMP_DIR"
  fi
}
trap cleanup EXIT

print_usage() {
  cat <<EOF
Instalador do $APP_NAME para Linux (v$INSTALLER_VERSION)

Uso:
  $(basename "$0") [opções] [caminho-do-AppImage]

Opções:
  --appimage <arquivo>  Caminho para o arquivo .AppImage (detectado automaticamente se omitido)
  --dir <pasta>         Diretório de instalação personalizado
  --system              Instala para todos os usuários em /opt/$APP_SLUG (requer root/sudo)
  -y, --yes             Instalação rápida sem perguntas interativas (usa padrões)
  --gui                 Usa assistente gráfico (zenity ou kdialog) quando disponível
  --cli                 Usa assistente no terminal
  --desktop             Cria atalho na Área de Trabalho (padrão)
  --no-desktop          Não cria atalho na Área de Trabalho
  --menu                Cria atalho no menu de aplicativos (padrão)
  --no-menu             Não cria atalho no menu de aplicativos
  --bin                 Cria comando '$APP_SLUG' no PATH do usuário (padrão)
  --no-bin              Não cria comando no terminal
  --launch              Abre o $APP_NAME automaticamente após instalar
  --no-launch           Não abre o $APP_NAME automaticamente após instalar
  --uninstall           Desinstala o $APP_NAME
  --purge-data          Com --uninstall, remove também a pasta de configurações do aplicativo
  -v, --version         Exibe a versão do instalador
  -h, --help            Exibe esta ajuda

Exemplos:
  ./$(basename "$0")
  ./$(basename "$0") --yes
  ./$(basename "$0") --appimage "./Agent Arsenal-$INSTALLER_VERSION.AppImage"
  ./$(basename "$0") --uninstall
EOF
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -h|--help)
        print_usage
        exit 0
        ;;
      -v|--version)
        printf '%s %s\n' "$APP_NAME Installer" "${BUNDLED_APPIMAGE_VERSION:-$INSTALLER_VERSION}"
        exit 0
        ;;
      -y|--yes)
        ASSUME_YES=1
        ;;
      --gui)
        MODE="gui"
        ;;
      --cli)
        MODE="cli"
        ;;
      --system)
        SYSTEM_INSTALL=1
        ;;
      --dir)
        shift
        [ "$#" -gt 0 ] || die "A opção --dir requer um caminho."
        CUSTOM_DIR="$1"
        ;;
      --dir=*)
        CUSTOM_DIR="${1#*=}"
        ;;
      --appimage)
        shift
        [ "$#" -gt 0 ] || die "A opção --appimage requer o caminho do arquivo."
        APPIMAGE_ARG="$1"
        ;;
      --appimage=*)
        APPIMAGE_ARG="${1#*=}"
        ;;
      --desktop)
        CREATE_DESKTOP=1
        ;;
      --no-desktop)
        CREATE_DESKTOP=0
        ;;
      --menu)
        CREATE_MENU=1
        ;;
      --no-menu)
        CREATE_MENU=0
        ;;
      --bin)
        CREATE_BIN=1
        ;;
      --no-bin)
        CREATE_BIN=0
        ;;
      --launch)
        LAUNCH_AFTER=1
        ;;
      --no-launch)
        LAUNCH_AFTER=0
        ;;
      --uninstall)
        DO_UNINSTALL=1
        ;;
      --purge-data)
        PURGE_DATA=1
        ;;
      --)
        shift
        if [ "$#" -gt 0 ] && [ -z "$APPIMAGE_ARG" ]; then
          APPIMAGE_ARG="$1"
        fi
        break
        ;;
      -*)
        die "Opção desconhecida: $1 (use --help para ver as opções)."
        ;;
      *)
        if [ -z "$APPIMAGE_ARG" ]; then
          APPIMAGE_ARG="$1"
        else
          die "Argumento inesperado: $1"
        fi
        ;;
    esac
    shift
  done
}

UI_TOOL="cli"

detect_ui_tool() {
  if [ "$ASSUME_YES" -eq 1 ] || [ "$MODE" = "cli" ]; then
    UI_TOOL="cli"
    return
  fi

  if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
    if command -v zenity >/dev/null 2>&1; then
      UI_TOOL="zenity"
      return
    fi
    if command -v kdialog >/dev/null 2>&1; then
      UI_TOOL="kdialog"
      return
    fi
  fi

  if [ "$MODE" = "gui" ]; then
    printf 'Aviso: zenity/kdialog ou sessão gráfica não disponível. Continuando no terminal.\n' >&2
  fi
  UI_TOOL="cli"
}

ui_info() {
  local title="$1"
  local msg="$2"
  case "$UI_TOOL" in
    zenity)
      zenity --info --title="$title" --text="$msg" --width=460 2>/dev/null || printf '\n%s\n%s\n' "$title" "$msg"
      ;;
    kdialog)
      kdialog --title "$title" --msgbox "$msg" 2>/dev/null || printf '\n%s\n%s\n' "$title" "$msg"
      ;;
    *)
      printf '\n%s\n%s\n' "$title" "$msg"
      ;;
  esac
}

ui_error() {
  local msg="$1"
  case "$UI_TOOL" in
    zenity)
      zenity --error --title="$APP_NAME — Erro" --text="$msg" --width=460 2>/dev/null || true
      ;;
    kdialog)
      kdialog --title "$APP_NAME — Erro" --error "$msg" 2>/dev/null || true
      ;;
  esac
  printf 'Erro: %s\n' "$msg" >&2
}

die() {
  ui_error "$1"
  exit 1
}

ui_confirm() {
  local title="$1"
  local prompt="$2"
  local default_yes="${3:-1}"

  if [ "$ASSUME_YES" -eq 1 ]; then
    return 0
  fi

  case "$UI_TOOL" in
    zenity)
      zenity --question --title="$title" --text="$prompt" --width=460 2>/dev/null
      return $?
      ;;
    kdialog)
      kdialog --title "$title" --yesno "$prompt" 2>/dev/null
      return $?
      ;;
    *)
      local hint="[S/n]"
      [ "$default_yes" -eq 0 ] && hint="[s/N]"
      if [ ! -t 0 ]; then
        [ "$default_yes" -eq 1 ] && return 0 || return 1
      fi
      local reply=""
      printf '%s %s ' "$prompt" "$hint"
      IFS= read -r reply || reply=""
      case "$reply" in
        [Ss]|[Ss][Ii][Mm]|[Yy]|[Yy][Ee][Ss]) return 0 ;;
        [Nn]|[Nn][Aa][Oo]|[Nn][Ãã][Oo]) return 1 ;;
        "") [ "$default_yes" -eq 1 ] && return 0 || return 1 ;;
        *) [ "$default_yes" -eq 1 ] && return 0 || return 1 ;;
      esac
      ;;
  esac
}

is_bundled() {
  [ -n "$BUNDLED_APPIMAGE_SIZE" ] && [ "$BUNDLED_APPIMAGE_SIZE" -gt 0 ] 2>/dev/null
}

resolve_desktop_dir() {
  if [ "$SYSTEM_INSTALL" -eq 1 ]; then
    printf ''
    return
  fi
  if command -v xdg-user-dir >/dev/null 2>&1; then
    local dir
    dir="$(xdg-user-dir DESKTOP 2>/dev/null || true)"
    if [ -n "$dir" ] && [ "$dir" != "$HOME" ] && [ -d "$dir" ]; then
      printf '%s' "$dir"
      return
    fi
  fi
  for candidate in "$HOME/Desktop" "$HOME/Área de Trabalho" "$HOME/Área de trabalho"; do
    if [ -d "$candidate" ]; then
      printf '%s' "$candidate"
      return
    fi
  done
  printf ''
}

resolve_downloads_dir() {
  if command -v xdg-user-dir >/dev/null 2>&1; then
    local dir
    dir="$(xdg-user-dir DOWNLOAD 2>/dev/null || true)"
    if [ -n "$dir" ] && [ -d "$dir" ]; then
      printf '%s' "$dir"
      return
    fi
  fi
  printf '%s/Downloads' "$HOME"
}

configure_paths() {
  if [ "$SYSTEM_INSTALL" -eq 1 ]; then
    if [ "$(id -u)" -ne 0 ]; then
      die "A instalação global (--system) requer privilégios de administrador. Execute com sudo."
    fi
    INSTALL_DIR="${CUSTOM_DIR:-/opt/$APP_SLUG}"
    BIN_DIR="/usr/local/bin"
    APPS_DIR="/usr/share/applications"
    ICON_THEME_DIR="/usr/share/icons/hicolor"
    ICON_DIR="$ICON_THEME_DIR/512x512/apps"
    DESKTOP_DIR=""
    CREATE_DESKTOP=0
  else
    local data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
    INSTALL_DIR="${CUSTOM_DIR:-$data_home/$APP_SLUG}"
    BIN_DIR="$HOME/.local/bin"
    APPS_DIR="$data_home/applications"
    ICON_THEME_DIR="$data_home/icons/hicolor"
    ICON_DIR="$ICON_THEME_DIR/512x512/apps"
    DESKTOP_DIR="$(resolve_desktop_dir)"
  fi

  APPIMAGE_DEST="$INSTALL_DIR/Agent-Arsenal.AppImage"
  LAUNCHER_DEST="$INSTALL_DIR/$APP_SLUG"
  UNINSTALLER_DEST="$INSTALL_DIR/uninstall.sh"
  VERSION_FILE="$INSTALL_DIR/version"
  MANIFEST_FILE="$INSTALL_DIR/manifest.env"
  LOCAL_ICON_DEST="$INSTALL_DIR/$APP_SLUG.png"
  ICON_DEST="$ICON_DIR/$APP_SLUG.png"
  DESKTOP_ENTRY_DEST="$APPS_DIR/$APP_SLUG.desktop"
  BIN_LINK="$BIN_DIR/$APP_SLUG"
  UNINSTALL_BIN_LINK="$BIN_DIR/$APP_SLUG-uninstall"
  DESKTOP_SHORTCUT_DEST=""
  if [ -n "$DESKTOP_DIR" ]; then
    DESKTOP_SHORTCUT_DEST="$DESKTOP_DIR/$APP_NAME.desktop"
  fi
}

find_local_appimage() {
  local search_dirs=()
  local downloads_dir
  downloads_dir="$(resolve_downloads_dir)"

  search_dirs+=("$SCRIPT_DIR" "$PWD" "$SCRIPT_DIR/../release" "$PWD/release" "$downloads_dir")

  local candidates=()
  local dir file
  for dir in "${search_dirs[@]}"; do
    [ -d "$dir" ] || continue
    while IFS= read -r -d '' file; do
      candidates+=("$file")
    done < <(find "$dir" -maxdepth 1 -type f \( -iname 'Agent Arsenal*.AppImage' -o -iname 'agent-arsenal*.AppImage' \) -print0 2>/dev/null || true)
    if [ "${#candidates[@]}" -gt 0 ]; then
      printf '%s\n' "${candidates[@]}" | sort -V | tail -n 1
      return 0
    fi
  done

  return 1
}

prompt_for_appimage_gui() {
  local chosen=""
  case "$UI_TOOL" in
    zenity)
      chosen="$(zenity --file-selection \
        --title="Selecione o arquivo .AppImage do $APP_NAME" \
        --file-filter="AppImage (*.AppImage) | *.AppImage *.appimage" \
        --file-filter="Todos os arquivos | *" 2>/dev/null || true)"
      ;;
    kdialog)
      chosen="$(kdialog --title "Selecione o arquivo .AppImage do $APP_NAME" \
        --getopenfilename "$HOME" "*.AppImage *.appimage | Arquivos AppImage" 2>/dev/null || true)"
      ;;
  esac
  printf '%s' "$chosen"
}

detect_appimage_version() {
  local file_path="$1"
  local filename
  filename="$(basename "$file_path")"

  if [[ "$filename" =~ ([0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.]+)?) ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
    return
  fi

  printf '%s' "$INSTALLER_VERSION"
}

read_installed_version() {
  if [ -f "$VERSION_FILE" ]; then
    tr -d '\r\n' < "$VERSION_FILE"
  elif [ -x "$APPIMAGE_DEST" ]; then
    printf 'desconhecida'
  else
    printf ''
  fi
}

escape_desktop_exec_arg() {
  local raw="$1"
  local escaped="$raw"
  escaped="${escaped//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  escaped="${escaped//\`/\\\`}"
  escaped="${escaped//\$/\\\$}"
  escaped="${escaped//%/%%}"
  printf '"%s"' "$escaped"
}

read_manifest_value() {
  local manifest="$1"
  local key="$2"
  [ -f "$manifest" ] || return 0
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "${key}="*)
        printf '%s' "${line#*=}"
        return 0
        ;;
    esac
  done < "$manifest"
}

refresh_desktop_caches() {
  if command -v update-desktop-database >/dev/null 2>&1 && [ -d "$APPS_DIR" ]; then
    update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
  fi
  if command -v gtk-update-icon-cache >/dev/null 2>&1 && [ -d "$ICON_THEME_DIR" ]; then
    gtk-update-icon-cache -f -t "$ICON_THEME_DIR" >/dev/null 2>&1 || true
  fi
  if command -v kbuildsycoca6 >/dev/null 2>&1; then
    kbuildsycoca6 >/dev/null 2>&1 || true
  elif command -v kbuildsycoca5 >/dev/null 2>&1; then
    kbuildsycoca5 >/dev/null 2>&1 || true
  fi
}

extract_bundled_appimage() {
  local dest="$1"
  local total_size
  total_size="$(wc -c < "$SCRIPT_PATH" | tr -d '[:space:]')"
  if [ -z "$total_size" ] || [ "$total_size" -le "$BUNDLED_APPIMAGE_SIZE" ]; then
    die "Instalador corrompido: payload do AppImage incompleto."
  fi

  tail -c "$BUNDLED_APPIMAGE_SIZE" "$SCRIPT_PATH" > "$dest"

  if [ -n "$BUNDLED_APPIMAGE_SHA256" ] && command -v sha256sum >/dev/null 2>&1; then
    local actual_sha
    actual_sha="$(sha256sum "$dest" | awk '{print $1}')"
    if [ "$actual_sha" != "$BUNDLED_APPIMAGE_SHA256" ]; then
      rm -f "$dest"
      die "Falha na verificação de integridade (SHA-256) do AppImage embutido."
    fi
  fi
}

extract_icon_and_version_from_appimage() {
  local appimage="$1"
  local out_icon="$2"
  local out_version_file="$3"

  TEMP_DIR="$(mktemp -d)"
  (
    cd "$TEMP_DIR"
    "$appimage" --appimage-extract "agent-arsenal.png" >/dev/null 2>&1 || true
    "$appimage" --appimage-extract "usr/share/icons/hicolor/512x512/apps/*.png" >/dev/null 2>&1 || true
    "$appimage" --appimage-extract "*.desktop" >/dev/null 2>&1 || true
  )

  local found_icon=""
  for candidate in \
    "$TEMP_DIR/squashfs-root/agent-arsenal.png" \
    "$TEMP_DIR/squashfs-root/usr/share/icons/hicolor/512x512/apps/agent-arsenal.png" \
    "$TEMP_DIR/squashfs-root/"*.png \
    "$SCRIPT_DIR/../resources/icon-512.png" \
    "$SCRIPT_DIR/resources/icon-512.png"; do
    if [ -f "$candidate" ]; then
      found_icon="$candidate"
      break
    fi
  done

  if [ -n "$found_icon" ]; then
    cp -f "$found_icon" "$out_icon"
  fi

  local desktop_candidate=""
  for desktop_candidate in "$TEMP_DIR/squashfs-root/"*.desktop; do
    if [ -f "$desktop_candidate" ]; then
      local extracted_version
      extracted_version="$(grep -m1 '^X-AppImage-Version=' "$desktop_candidate" 2>/dev/null | cut -d= -f2- | tr -d '\r\n' || true)"
      if [ -n "$extracted_version" ]; then
        printf '%s' "$extracted_version" > "$out_version_file"
      fi
      break
    fi
  done

  rm -rf "$TEMP_DIR"
  TEMP_DIR=""
}

write_launcher_wrapper() {
  cat <<'EOF' > "$LAUNCHER_DEST"
#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
APPIMAGE="$INSTALL_DIR/Agent-Arsenal.AppImage"

if [ ! -x "$APPIMAGE" ]; then
  echo "Erro: AppImage não encontrado em $APPIMAGE" >&2
  exit 1
fi

if [ -d "$HOME/.local/bin" ]; then
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) export PATH="$HOME/.local/bin:$PATH" ;;
  esac
fi

has_fuse2() {
  [ -r /dev/fuse ] && [ -w /dev/fuse ] || return 1
  if command -v ldconfig >/dev/null 2>&1; then
    ldconfig -p 2>/dev/null | grep -q 'libfuse\.so\.2' && return 0
  fi
  for lib in \
    /lib/libfuse.so.2 \
    /usr/lib/libfuse.so.2 \
    /lib64/libfuse.so.2 \
    /usr/lib64/libfuse.so.2 \
    /lib/x86_64-linux-gnu/libfuse.so.2 \
    /usr/lib/x86_64-linux-gnu/libfuse.so.2 \
    /lib/aarch64-linux-gnu/libfuse.so.2 \
    /usr/lib/aarch64-linux-gnu/libfuse.so.2; do
    [ -e "$lib" ] && return 0
  done
  return 1
}

if [ -z "${APPIMAGE_EXTRACT_AND_RUN:-}" ] && ! has_fuse2; then
  export APPIMAGE_EXTRACT_AND_RUN=1
fi

has_sandbox_flag=0
for arg in "$@"; do
  case "$arg" in
    --no-sandbox|--sandbox)
      has_sandbox_flag=1
      break
      ;;
  esac
done

if [ "${ARSENAL_ENABLE_SANDBOX:-0}" != "1" ] && [ "$has_sandbox_flag" -eq 0 ]; then
  exec "$APPIMAGE" --no-sandbox "$@"
fi

exec "$APPIMAGE" "$@"
EOF
  chmod 0755 "$LAUNCHER_DEST"
}

write_desktop_file() {
  local target="$1"
  local icon_value="$2"
  local exec_cmd uninstall_cmd
  exec_cmd="$(escape_desktop_exec_arg "$LAUNCHER_DEST")"
  uninstall_cmd="$(escape_desktop_exec_arg "$UNINSTALLER_DEST")"

  cat <<EOF > "$target"
[Desktop Entry]
Type=Application
Version=1.0
Name=$APP_NAME
GenericName=AI CLI Workspace
Comment=$APP_COMMENT
Exec=$exec_cmd %U
Icon=$icon_value
Terminal=false
Categories=Development;Utility;
StartupNotify=true
StartupWMClass=$APP_WM_CLASS
X-AppImage-Version=$TARGET_VERSION
Actions=Uninstall;

[Desktop Action Uninstall]
Name=Desinstalar $APP_NAME
Exec=$uninstall_cmd
EOF
}

write_uninstaller() {
  cat <<'EOF' > "$UNINSTALLER_DEST"
#!/usr/bin/env bash
set -euo pipefail

APP_NAME="Agent Arsenal"
SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
MANIFEST_FILE="$SCRIPT_DIR/manifest.env"

ASSUME_YES=0
PURGE_DATA=0
MODE="auto"

while [ "$#" -gt 0 ]; do
  case "$1" in
    -y|--yes) ASSUME_YES=1 ;;
    --purge-data) PURGE_DATA=1 ;;
    --gui) MODE="gui" ;;
    --cli) MODE="cli" ;;
    -h|--help)
      printf 'Uso: %s [--yes] [--purge-data] [--gui|--cli]\n' "$(basename "$0")"
      exit 0
      ;;
    *)
      printf 'Opção desconhecida: %s\n' "$1" >&2
      exit 1
      ;;
  esac
  shift
done

UI_TOOL="cli"
if [ "$ASSUME_YES" -eq 0 ] && [ "$MODE" != "cli" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
  if command -v zenity >/dev/null 2>&1; then
    UI_TOOL="zenity"
  elif command -v kdialog >/dev/null 2>&1; then
    UI_TOOL="kdialog"
  fi
fi

read_key() {
  local key="$1"
  [ -f "$MANIFEST_FILE" ] || return 0
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "${key}="*)
        printf '%s' "${line#*=}"
        return 0
        ;;
    esac
  done < "$MANIFEST_FILE"
}

INSTALL_DIR="$(read_key INSTALL_DIR)"
[ -n "$INSTALL_DIR" ] || INSTALL_DIR="$SCRIPT_DIR"
DESKTOP_ENTRY="$(read_key DESKTOP_ENTRY)"
DESKTOP_SHORTCUT="$(read_key DESKTOP_SHORTCUT)"
ICON_FILE="$(read_key ICON_FILE)"
ICON_THEME_DIR="$(read_key ICON_THEME_DIR)"
APPS_DIR="$(read_key APPS_DIR)"
BIN_LINK="$(read_key BIN_LINK)"
UNINSTALL_BIN_LINK="$(read_key UNINSTALL_BIN_LINK)"

confirm_uninstall() {
  local msg="Deseja desinstalar o $APP_NAME?\n\nDiretório: $INSTALL_DIR\nSeus projetos, memórias e skills pessoais serão preservados."
  if [ "$PURGE_DATA" -eq 1 ]; then
    msg="Deseja desinstalar o $APP_NAME e remover também os dados de configuração em ${XDG_CONFIG_HOME:-$HOME/.config}/$APP_NAME?"
  fi
  [ "$ASSUME_YES" -eq 1 ] && return 0
  case "$UI_TOOL" in
    zenity)
      zenity --question --title="Desinstalar $APP_NAME" --text="$msg" --width=460 2>/dev/null
      return $?
      ;;
    kdialog)
      kdialog --title "Desinstalar $APP_NAME" --yesno "$msg" 2>/dev/null
      return $?
      ;;
    *)
      printf '%b\nConfirmar desinstalação? [s/N] ' "$msg"
      [ -t 0 ] || return 1
      local reply=""
      IFS= read -r reply || reply=""
      case "$reply" in
        [Ss]|[Ss][Ii][Mm]|[Yy]|[Yy][Ee][Ss]) return 0 ;;
        *) return 1 ;;
      esac
      ;;
  esac
}

if ! confirm_uninstall; then
  printf 'Desinstalação cancelada.\n'
  exit 0
fi

for path in "$DESKTOP_ENTRY" "$DESKTOP_SHORTCUT" "$ICON_FILE" "$BIN_LINK" "$UNINSTALL_BIN_LINK"; do
  if [ -n "$path" ] && { [ -e "$path" ] || [ -L "$path" ]; }; then
    rm -f "$path"
  fi
done

if [ -n "$INSTALL_DIR" ] && [ "$INSTALL_DIR" != "/" ] && [ "$INSTALL_DIR" != "$HOME" ] && [ -d "$INSTALL_DIR" ]; then
  rm -rf "$INSTALL_DIR"
fi

if [ "$PURGE_DATA" -eq 1 ]; then
  config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/$APP_NAME"
  if [ -d "$config_dir" ]; then
    rm -rf "$config_dir"
  fi
fi

if command -v update-desktop-database >/dev/null 2>&1 && [ -n "$APPS_DIR" ] && [ -d "$APPS_DIR" ]; then
  update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1 && [ -n "$ICON_THEME_DIR" ] && [ -d "$ICON_THEME_DIR" ]; then
  gtk-update-icon-cache -f -t "$ICON_THEME_DIR" >/dev/null 2>&1 || true
fi

done_msg="$APP_NAME foi desinstalado com sucesso."
if [ "$PURGE_DATA" -eq 0 ]; then
  done_msg="$done_msg\nSeus dados pessoais em ${XDG_CONFIG_HOME:-$HOME/.config}/$APP_NAME foram preservados."
fi

case "$UI_TOOL" in
  zenity)
    zenity --info --title="$APP_NAME" --text="$done_msg" --width=420 2>/dev/null || true
    ;;
  kdialog)
    kdialog --title "$APP_NAME" --msgbox "$done_msg" 2>/dev/null || true
    ;;
  *)
    printf '%b\n' "$done_msg"
    ;;
esac
EOF
  chmod 0755 "$UNINSTALLER_DEST"
}

write_manifest() {
  cat <<EOF > "$MANIFEST_FILE"
INSTALL_DIR=$INSTALL_DIR
APPIMAGE_DEST=$APPIMAGE_DEST
LAUNCHER_DEST=$LAUNCHER_DEST
UNINSTALLER_DEST=$UNINSTALLER_DEST
APPS_DIR=$APPS_DIR
ICON_THEME_DIR=$ICON_THEME_DIR
DESKTOP_ENTRY=$([ "$CREATE_MENU" -eq 1 ] && printf '%s' "$DESKTOP_ENTRY_DEST" || printf '')
DESKTOP_SHORTCUT=$([ "$CREATE_DESKTOP" -eq 1 ] && [ -n "$DESKTOP_SHORTCUT_DEST" ] && printf '%s' "$DESKTOP_SHORTCUT_DEST" || printf '')
ICON_FILE=$([ -f "$ICON_DEST" ] && printf '%s' "$ICON_DEST" || printf '')
BIN_LINK=$([ "$CREATE_BIN" -eq 1 ] && printf '%s' "$BIN_LINK" || printf '')
UNINSTALL_BIN_LINK=$([ "$CREATE_BIN" -eq 1 ] && printf '%s' "$UNINSTALL_BIN_LINK" || printf '')
SYSTEM_INSTALL=$SYSTEM_INSTALL
EOF
}

perform_uninstall() {
  if [ -x "$UNINSTALLER_DEST" ]; then
    local args=()
    [ "$ASSUME_YES" -eq 1 ] && args+=(--yes)
    [ "$PURGE_DATA" -eq 1 ] && args+=(--purge-data)
    [ "$MODE" = "gui" ] && args+=(--gui)
    [ "$MODE" = "cli" ] && args+=(--cli)
    exec "$UNINSTALLER_DEST" "${args[@]}"
  fi

  if [ ! -d "$INSTALL_DIR" ] && [ ! -e "$DESKTOP_ENTRY_DEST" ] && [ ! -L "$BIN_LINK" ]; then
    ui_info "$APP_NAME" "Nenhuma instalação do $APP_NAME foi encontrada em $INSTALL_DIR."
    exit 0
  fi

  if ! ui_confirm "Desinstalar $APP_NAME" "Deseja remover os arquivos do $APP_NAME em $INSTALL_DIR?" 0; then
    printf 'Desinstalação cancelada.\n'
    exit 0
  fi

  rm -f "$DESKTOP_ENTRY_DEST" "$ICON_DEST" "$BIN_LINK" "$UNINSTALL_BIN_LINK"
  [ -n "$DESKTOP_SHORTCUT_DEST" ] && rm -f "$DESKTOP_SHORTCUT_DEST"
  if [ "$INSTALL_DIR" != "/" ] && [ "$INSTALL_DIR" != "$HOME" ] && [ -d "$INSTALL_DIR" ]; then
    rm -rf "$INSTALL_DIR"
  fi
  if [ "$PURGE_DATA" -eq 1 ]; then
    rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/$APP_NAME"
  fi
  refresh_desktop_caches
  ui_info "$APP_NAME" "$APP_NAME foi desinstalado com sucesso."
  exit 0
}

prompt_install_options() {
  local existing_version="$1"
  local target_version="$2"

  if [ "$ASSUME_YES" -eq 1 ]; then
    [ -z "$LAUNCH_AFTER" ] && LAUNCH_AFTER=0
    return 0
  fi

  local action_title="Instalar $APP_NAME $target_version"
  local action_summary="O $APP_NAME ($target_version) será instalado em:\n$INSTALL_DIR"
  if [ -n "$existing_version" ]; then
    if [ "$existing_version" = "$target_version" ]; then
      action_title="Reinstalar $APP_NAME $target_version"
      action_summary="O $APP_NAME ($existing_version) já está instalado em:\n$INSTALL_DIR\n\nSeus projetos, memórias e configurações serão preservados."
    else
      action_title="Atualizar $APP_NAME ($existing_version → $target_version)"
      action_summary="Atualização de $existing_version para $target_version em:\n$INSTALL_DIR\n\nSeus projetos, memórias e configurações serão preservados."
    fi
  fi

  case "$UI_TOOL" in
    zenity)
      if [ -n "$existing_version" ]; then
        local action_choice
        action_choice="$(zenity --list --radiolist \
          --title="$action_title" \
          --text="$action_summary\n\nEscolha o que deseja fazer:" \
          --width=500 --height=290 \
          --column="" --column="Ação" --column="Descrição" \
          TRUE "install" "Atualizar / Reinstalar $APP_NAME $target_version" \
          FALSE "uninstall" "Desinstalar $APP_NAME" 2>/dev/null || true)"
        case "$action_choice" in
          uninstall) perform_uninstall ;;
          install) ;;
          *) printf 'Instalação cancelada.\n'; exit 0 ;;
        esac
      else
        if ! zenity --question \
          --title="$action_title" \
          --text="$action_summary\n\nDeseja continuar?" \
          --ok-label="Continuar" --cancel-label="Cancelar" --width=480 2>/dev/null; then
          printf 'Instalação cancelada.\n'
          exit 0
        fi
      fi

      local checklist_args=(
        --list --checklist
        --title="$action_title — Opções"
        --text="Selecione os itens de integração desejados:"
        --width=500 --height=310
        --separator="|"
        --column="Ativar" --column="ID" --column="Opção"
        --hide-column=2
        "$([ "$CREATE_MENU" -eq 1 ] && printf TRUE || printf FALSE)" "menu" "Criar atalho no menu de aplicativos"
      )
      if [ "$SYSTEM_INSTALL" -eq 0 ] && [ -n "$DESKTOP_DIR" ]; then
        checklist_args+=("$([ "$CREATE_DESKTOP" -eq 1 ] && printf TRUE || printf FALSE)" "desktop" "Criar atalho na Área de Trabalho")
      fi
      checklist_args+=("$([ "$CREATE_BIN" -eq 1 ] && printf TRUE || printf FALSE)" "bin" "Criar comando '$APP_SLUG' no terminal")
      checklist_args+=("$([ "${LAUNCH_AFTER:-1}" -eq 1 ] && printf TRUE || printf FALSE)" "launch" "Iniciar o $APP_NAME ao concluir")

      local selected
      if ! selected="$(zenity "${checklist_args[@]}" 2>/dev/null)"; then
        printf 'Instalação cancelada.\n'
        exit 0
      fi

      CREATE_MENU=0
      CREATE_DESKTOP=0
      CREATE_BIN=0
      LAUNCH_AFTER=0
      case "|$selected|" in
        *"|menu|"*) CREATE_MENU=1 ;;
      esac
      case "|$selected|" in
        *"|desktop|"*) CREATE_DESKTOP=1 ;;
      esac
      case "|$selected|" in
        *"|bin|"*) CREATE_BIN=1 ;;
      esac
      case "|$selected|" in
        *"|launch|"*) LAUNCH_AFTER=1 ;;
      esac
      ;;

    kdialog)
      if [ -n "$existing_version" ]; then
        local kchoice
        kchoice="$(kdialog --title "$action_title" --menu "$action_summary" \
          install "Atualizar / Reinstalar $APP_NAME $target_version" \
          uninstall "Desinstalar $APP_NAME" 2>/dev/null || true)"
        case "$kchoice" in
          uninstall) perform_uninstall ;;
          install) ;;
          *) printf 'Instalação cancelada.\n'; exit 0 ;;
        esac
      else
        if ! kdialog --title "$action_title" --yesno "$action_summary\n\nDeseja iniciar a instalação?" 2>/dev/null; then
          printf 'Instalação cancelada.\n'
          exit 0
        fi
      fi
      if [ "$SYSTEM_INSTALL" -eq 0 ] && [ -n "$DESKTOP_DIR" ]; then
        if kdialog --title "$APP_NAME" --yesno "Deseja criar um atalho na Área de Trabalho?" 2>/dev/null; then
          CREATE_DESKTOP=1
        else
          CREATE_DESKTOP=0
        fi
      fi
      if [ -z "$LAUNCH_AFTER" ]; then
        LAUNCH_AFTER=1
      fi
      ;;

    *)
      printf '\n==================================================\n'
      printf '  %s\n' "$action_title"
      printf '==================================================\n'
      printf '%b\n\n' "$action_summary"

      if [ -n "$existing_version" ] && [ -t 0 ]; then
        printf 'Escolha uma opção:\n'
        printf '  1) Atualizar / Reinstalar %s %s (padrão)\n' "$APP_NAME" "$target_version"
        printf '  2) Desinstalar %s\n' "$APP_NAME"
        printf '  3) Cancelar\n'
        printf 'Opção [1]: '
        local choice=""
        IFS= read -r choice || choice=""
        case "$choice" in
          2) perform_uninstall ;;
          3) printf 'Instalação cancelada.\n'; exit 0 ;;
          ""|1) ;;
          *) printf 'Instalação cancelada.\n'; exit 0 ;;
        esac
      elif ! ui_confirm "$action_title" "Deseja continuar com a instalação?" 1; then
        printf 'Instalação cancelada.\n'
        exit 0
      fi

      if [ "$SYSTEM_INSTALL" -eq 0 ] && [ -n "$DESKTOP_DIR" ]; then
        if ui_confirm "$APP_NAME" "Criar atalho na Área de Trabalho ($DESKTOP_DIR)?" "$CREATE_DESKTOP"; then
          CREATE_DESKTOP=1
        else
          CREATE_DESKTOP=0
        fi
      fi

      if [ -z "$LAUNCH_AFTER" ]; then
        if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
          if ui_confirm "$APP_NAME" "Iniciar o $APP_NAME ao concluir a instalação?" 1; then
            LAUNCH_AFTER=1
          else
            LAUNCH_AFTER=0
          fi
        else
          LAUNCH_AFTER=0
        fi
      fi
      ;;
  esac
}

run_install_steps() {
  local source_mode="$1"
  local source_appimage="$2"

  local prev_desktop_entry prev_desktop_shortcut prev_bin_link prev_uninstall_bin_link
  prev_desktop_entry="$(read_manifest_value "$MANIFEST_FILE" DESKTOP_ENTRY)"
  prev_desktop_shortcut="$(read_manifest_value "$MANIFEST_FILE" DESKTOP_SHORTCUT)"
  prev_bin_link="$(read_manifest_value "$MANIFEST_FILE" BIN_LINK)"
  prev_uninstall_bin_link="$(read_manifest_value "$MANIFEST_FILE" UNINSTALL_BIN_LINK)"

  report_progress() {
    local pct="$1"
    local text="$2"
    if [ "$UI_TOOL" = "zenity" ]; then
      printf '%s\n# %s\n' "$pct" "$text"
    else
      printf '[%3s%%] %s\n' "$pct" "$text"
    fi
  }

  report_progress 10 "Preparando diretório de instalação..."
  mkdir -p "$INSTALL_DIR"
  [ "$CREATE_MENU" -eq 1 ] && mkdir -p "$APPS_DIR"
  [ "$CREATE_BIN" -eq 1 ] && mkdir -p "$BIN_DIR"
  mkdir -p "$ICON_DIR"

  local staged_appimage="$INSTALL_DIR/.Agent-Arsenal.AppImage.tmp.$$"
  if [ "$source_mode" = "bundled" ]; then
    report_progress 25 "Extraindo e verificando o AppImage do $APP_NAME..."
    extract_bundled_appimage "$staged_appimage"
  else
    report_progress 25 "Copiando AppImage do $APP_NAME..."
    cp -f "$source_appimage" "$staged_appimage"
  fi
  chmod 0755 "$staged_appimage"
  mv -f "$staged_appimage" "$APPIMAGE_DEST"

  report_progress 55 "Extraindo ícone e metadados do aplicativo..."
  local detected_version_file="$INSTALL_DIR/.version.detected.$$"
  rm -f "$detected_version_file"
  extract_icon_and_version_from_appimage "$APPIMAGE_DEST" "$LOCAL_ICON_DEST" "$detected_version_file"
  if [ -s "$detected_version_file" ]; then
    TARGET_VERSION="$(tr -d '\r\n' < "$detected_version_file")"
  fi
  rm -f "$detected_version_file"

  local icon_ref="$APP_SLUG"
  if [ -f "$LOCAL_ICON_DEST" ]; then
    cp -f "$LOCAL_ICON_DEST" "$ICON_DEST"
  else
    icon_ref="$APP_SLUG"
  fi

  printf '%s\n' "$TARGET_VERSION" > "$VERSION_FILE"

  report_progress 72 "Configurando inicializador inteligente (com fallback automático sem FUSE)..."
  write_launcher_wrapper
  write_uninstaller

  report_progress 84 "Criando atalhos e integração com o sistema..."
  if [ "$CREATE_MENU" -eq 1 ]; then
    write_desktop_file "$DESKTOP_ENTRY_DEST" "$icon_ref"
    chmod 0644 "$DESKTOP_ENTRY_DEST"
  elif [ -n "$prev_desktop_entry" ] && [ -f "$prev_desktop_entry" ]; then
    rm -f "$prev_desktop_entry"
  fi

  if [ "$CREATE_DESKTOP" -eq 1 ] && [ -n "$DESKTOP_SHORTCUT_DEST" ]; then
    local desktop_icon="$icon_ref"
    [ -f "$LOCAL_ICON_DEST" ] && desktop_icon="$LOCAL_ICON_DEST"
    write_desktop_file "$DESKTOP_SHORTCUT_DEST" "$desktop_icon"
    chmod 0755 "$DESKTOP_SHORTCUT_DEST"
    if command -v gio >/dev/null 2>&1; then
      gio set "$DESKTOP_SHORTCUT_DEST" metadata::trusted true >/dev/null 2>&1 || true
    fi
  elif [ -n "$prev_desktop_shortcut" ] && [ -f "$prev_desktop_shortcut" ]; then
    rm -f "$prev_desktop_shortcut"
  fi

  if [ "$CREATE_BIN" -eq 1 ]; then
    ln -sf "$LAUNCHER_DEST" "$BIN_LINK"
    ln -sf "$UNINSTALLER_DEST" "$UNINSTALL_BIN_LINK"
  else
    [ -n "$prev_bin_link" ] && rm -f "$prev_bin_link"
    [ -n "$prev_uninstall_bin_link" ] && rm -f "$prev_uninstall_bin_link"
  fi

  write_manifest

  report_progress 95 "Atualizando caches do menu e de ícones..."
  refresh_desktop_caches
  report_progress 100 "Instalação concluída!"
}

launch_installed_app() {
  if [ -x "$LAUNCHER_DEST" ]; then
    nohup "$LAUNCHER_DEST" >/dev/null 2>&1 &
  fi
}

main() {
  parse_args "$@"
  detect_ui_tool
  configure_paths

  if [ "$DO_UNINSTALL" -eq 1 ]; then
    perform_uninstall
  fi

  local source_mode="file"
  local source_appimage=""

  if [ -n "$APPIMAGE_ARG" ]; then
    [ -f "$APPIMAGE_ARG" ] || die "Arquivo AppImage não encontrado: $APPIMAGE_ARG"
    source_appimage="$(readlink -f "$APPIMAGE_ARG" 2>/dev/null || printf '%s' "$APPIMAGE_ARG")"
    TARGET_VERSION="$(detect_appimage_version "$source_appimage")"
  elif is_bundled; then
    source_mode="bundled"
    TARGET_VERSION="${BUNDLED_APPIMAGE_VERSION:-$INSTALLER_VERSION}"
  else
    if source_appimage="$(find_local_appimage)"; then
      TARGET_VERSION="$(detect_appimage_version "$source_appimage")"
    elif [ "$UI_TOOL" = "zenity" ] || [ "$UI_TOOL" = "kdialog" ]; then
      source_appimage="$(prompt_for_appimage_gui)"
      [ -n "$source_appimage" ] || { printf 'Instalação cancelada.\n'; exit 0; }
      [ -f "$source_appimage" ] || die "Arquivo AppImage não encontrado: $source_appimage"
      TARGET_VERSION="$(detect_appimage_version "$source_appimage")"
    else
      die "Nenhum arquivo .AppImage encontrado automaticamente. Informe o caminho com: $(basename "$0") --appimage ./Agent\\ Arsenal-$INSTALLER_VERSION.AppImage"
    fi
  fi

  local existing_version
  existing_version="$(read_installed_version)"

  prompt_install_options "$existing_version" "$TARGET_VERSION"

  if [ "$UI_TOOL" = "zenity" ]; then
    local status_file
    status_file="$(mktemp)"
    printf '1' > "$status_file"
    (
      run_install_steps "$source_mode" "$source_appimage"
      printf '0' > "$status_file"
    ) | zenity --progress \
      --title="Instalando $APP_NAME" \
      --text="Iniciando instalação..." \
      --percentage=0 \
      --auto-close \
      --no-cancel \
      --width=460 2>/dev/null || true
    local step_status
    step_status="$(cat "$status_file" 2>/dev/null || printf '1')"
    rm -f "$status_file"
    [ "$step_status" = "0" ] || die "A instalação falhou durante a cópia dos arquivos."
  else
    run_install_steps "$source_mode" "$source_appimage"
  fi

  local installed_version
  installed_version="$(read_installed_version)"

  local summary="$APP_NAME $installed_version foi instalado com sucesso!\n\n"
  summary+="Pasta: $INSTALL_DIR\n"
  [ "$CREATE_MENU" -eq 1 ] && summary+="Menu de aplicativos: $DESKTOP_ENTRY_DEST\n"
  [ "$CREATE_DESKTOP" -eq 1 ] && [ -n "$DESKTOP_SHORTCUT_DEST" ] && summary+="Área de Trabalho: $DESKTOP_SHORTCUT_DEST\n"
  [ "$CREATE_BIN" -eq 1 ] && summary+="Comando no terminal: $APP_SLUG\n"
  summary+="Desinstalador: $UNINSTALLER_DEST"

  if [ "$CREATE_BIN" -eq 1 ] && [ "$SYSTEM_INSTALL" -eq 0 ]; then
    case ":$PATH:" in
      *":$BIN_DIR:"*) ;;
      *)
        summary+="\n\nDica: adicione '$BIN_DIR' ao seu PATH para executar '$APP_SLUG' em qualquer terminal."
        ;;
    esac
  fi

  if [ "$ASSUME_YES" -eq 0 ]; then
    ui_info "$APP_NAME — Instalação concluída" "$summary"
  else
    printf '\n%b\n' "$summary"
  fi

  if [ "${LAUNCH_AFTER:-0}" -eq 1 ]; then
    launch_installed_app
  fi
}

main "$@"
exit $?
# __AGENT_ARSENAL_APPIMAGE_PAYLOAD_BELOW__
