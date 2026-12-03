#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# WA-Ubot — Universal Installer & Installation Validator
# Installs Node.js dependencies, Baileys postinstall patch, FFmpeg/WebP tools,
# and validates runtime readiness without touching existing vault/sessions.
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ASSUME_YES=0
NO_SYSTEM=0
CHECK_ONLY=0
CHECK_FAILS=0

usage() {
  cat <<EOF
Usage: ./install.sh [OPTIONS]

Installer & validator for WA-Ubot.

Options:
  -y, --yes        Unattended mode (auto-accept system package & NVM installs)
  --no-system      Skip installing OS packages (apt/dnf/pacman) and NVM
  --check          Read-only validation check (exit 0 only if installation is healthy)
  -h, --help       Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--yes) ASSUME_YES=1; shift ;;
    --no-system) NO_SYSTEM=1; shift ;;
    --check) CHECK_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "❌ Unknown option: $1"; usage; exit 1 ;;
  esac
done

info() { echo "ℹ️  $*"; }
ok()   { echo "✅ $*"; }
warn() { echo "⚠️  $*"; }
fail() { echo "❌ $*"; CHECK_FAILS=$((CHECK_FAILS + 1)); }

run_priv() {
  if [[ "$EUID" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    fail "Akses root/sudo dibutuhkan untuk: $*"
    return 1
  fi
}

find_node() {
  local cand=""
  if command -v node >/dev/null 2>&1; then
    cand="$(command -v node)"
  else
    cand="$(ls -d "$HOME/.nvm/versions/node/"*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
  fi
  echo "$cand"
}

node_major() {
  local bin="$1"
  "$bin" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo "0"
}

install_system_deps() {
  [[ "$NO_SYSTEM" -eq 1 ]] && { warn "Skipping system package install (--no-system)."; return 0; }
  local missing=()
  command -v ffmpeg >/dev/null 2>&1 || missing+=(ffmpeg)
  command -v webpmux >/dev/null 2>&1 || missing+=(webp)
  command -v curl >/dev/null 2>&1 || missing+=(curl)
  command -v git >/dev/null 2>&1 || missing+=(git)

  if [[ ${#missing[@]} -gt 0 ]]; then
    info "Installing missing OS packages: ${missing[*]}"
    if command -v apt-get >/dev/null 2>&1; then
      run_priv apt-get update -qq
      run_priv env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}"
    elif command -v dnf >/dev/null 2>&1; then
      run_priv dnf install -y "${missing[@]}"
    elif command -v pacman >/dev/null 2>&1; then
      run_priv pacman -Sy --noconfirm "${missing[@]}"
    else
      warn "Package manager tidak dikenali; install manual: ${missing[*]}"
    fi
  fi

  local nbin major
  nbin="$(find_node)"
  major=0
  [[ -n "$nbin" ]] && major="$(node_major "$nbin")"
  if [[ "$major" -lt 20 ]]; then
    info "Installing Node.js 24 LTS via NVM..."
    export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
    if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
      curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
    fi
    # shellcheck disable=SC1091
    source "$NVM_DIR/nvm.sh"
    nvm install 24
    nvm alias default 24
  fi
}

validate_installation() {
  echo "=== Validasi Instalasi WA-Ubot ($ROOT_DIR) ==="
  local nbin major
  nbin="$(find_node)"
  if [[ -n "$nbin" && -x "$nbin" ]]; then
    major="$(node_major "$nbin")"
    if [[ "$major" -ge 20 ]]; then
      ok "Node.js: $($nbin -v) ($nbin)"
    else
      fail "Node.js terlalu lama ($($nbin -v)); butuh v20+"
    fi
  else
    fail "Node.js tidak ditemukan (butuh v20+, disarankan v24)."
  fi

  for bin in ffmpeg ffprobe webpmux cwebp; do
    if command -v "$bin" >/dev/null 2>&1; then
      ok "Binary '$bin' tersedia ($(command -v "$bin"))"
    else
      fail "Binary '$bin' belum terinstall (paket: ffmpeg / webp)."
    fi
  done

  if [[ -d "$ROOT_DIR/node_modules/@whiskeysockets/baileys" ]]; then
    ok "Dependencies npm terinstall (Baileys tersedia)"
  else
    fail "node_modules/@whiskeysockets/baileys belum ada — jalankan npm install."
  fi

  if [[ -n "$nbin" && -x "$nbin" && -d "$ROOT_DIR/node_modules" ]]; then
    if (cd "$ROOT_DIR" && "$nbin" --input-type=module -e 'import "@whiskeysockets/baileys"; import "dotenv"; import "node-cache"; import "pino"; import "qrcode-terminal";' 2>/dev/null); then
      ok "Import ESM Node.js (baileys, dotenv, node-cache, pino, qrcode-terminal) valid"
    else
      fail "Gagal import package Node.js di $ROOT_DIR/node_modules"
    fi

    local syntax_bad=0
    for f in "$ROOT_DIR"/src/*.js "$ROOT_DIR"/scripts/*.js; do
      [[ -f "$f" ]] || continue
      if ! "$nbin" --check "$f" >/dev/null 2>&1; then
        fail "Syntax error Node.js pada $(basename "$f")"
        syntax_bad=1
      fi
    done
    [[ "$syntax_bad" -eq 0 ]] && ok "Syntax check src/*.js & scripts/*.js bersih"

    if grep -q "message.stickerPackMessage" "$ROOT_DIR/node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js" 2>/dev/null; then
      ok "Baileys stickerPackMessage patch terpasang"
    else
      warn "Patch Baileys stickerPackMessage belum terdeteksi — jalankan: node scripts/patch-baileys.js"
    fi
  fi

  if [[ -f "$ROOT_DIR/.env" ]]; then
    ok "File .env ditemukan"
  else
    warn "File .env belum ada (salin dari .env.example lalu isi WA_PHONE_NUMBER / WORKER_SECRET)"
  fi

  if [[ -f "$ROOT_DIR/vault/wa_session.enc" ]]; then
    ok "Encrypted vault/wa_session.enc sudah ada (siap start)"
  else
    info "vault/wa_session.enc belum ada — pair dulu pakai: ./pair.sh 628NOMOR_WA"
  fi

  if [[ "$CHECK_FAILS" -gt 0 ]]; then
    echo "❌ Validasi WA-Ubot gagal ($CHECK_FAILS error)."
    return 1
  fi
  echo "🎉 Validasi WA-Ubot LULUS!"
  return 0
}

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  validate_installation
  exit $?
fi

cd "$ROOT_DIR"
install_system_deps

NBIN="$(find_node)"
if [[ -z "$NBIN" || ! -x "$NBIN" ]]; then
  echo "❌ Node.js tidak tersedia setelah setup."
  exit 1
fi
NPM_BIN="$(dirname "$NBIN")/npm"
if [[ ! -x "$NPM_BIN" ]]; then
  NPM_BIN="$(command -v npm)"
fi

echo "📦 Menjalankan npm install (otomatis apply patch Baileys)..."
PATH="$(dirname "$NBIN"):$PATH" "$NPM_BIN" install --no-audit --no-fund

if [[ ! -f "$ROOT_DIR/.env" && -f "$ROOT_DIR/.env.example" ]]; then
  cp "$ROOT_DIR/.env.example" "$ROOT_DIR/.env"
  chmod 600 "$ROOT_DIR/.env"
  ok "Membuat .env baru dari .env.example (mode 0600)"
fi

mkdir -p -m 700 "$ROOT_DIR/vault" "$ROOT_DIR/data" "$ROOT_DIR/tmp" "$ROOT_DIR/logs"
chmod +x "$ROOT_DIR/start.sh" "$ROOT_DIR/pair.sh" "$ROOT_DIR/setup-service.sh" "$ROOT_DIR/spawn-client.sh" "$ROOT_DIR/install.sh" 2>/dev/null || true

validate_installation
echo ""
echo "Langkah berikutnya:"
echo "  1. Isi .env (WA_PHONE_NUMBER, GEMINI_KEYS, WORKER_SECRET, dll)"
echo "  2. Pair WhatsApp: ./pair.sh 628NOMOR_WA"
echo "  3. Pasang service: ./setup-service.sh"
