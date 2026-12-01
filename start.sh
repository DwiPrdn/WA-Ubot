#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node 2>/dev/null || ls -d "$HOME/.nvm/versions/node/"*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "❌ Node.js tidak ditemukan! Install Node.js v20+ atau set NODE_BIN."
  exit 1
fi
cd "$ROOT_DIR"

if [[ ! -f "$ROOT_DIR/vault/wa_session.enc" ]]; then
  echo "⚠️  Encrypted WA vault belum ada ($ROOT_DIR/vault/wa_session.enc)."
  echo "👉 Pairing dulu dengan: cd $ROOT_DIR && ./pair.sh 628xxxxxxxxxx"
  exit 1
fi

exec "$NODE_BIN" "$ROOT_DIR/src/index.js" "$@"
