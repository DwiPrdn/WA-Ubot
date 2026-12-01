#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node 2>/dev/null || ls -d "$HOME/.nvm/versions/node/"*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)}"
PY_BIN="${PY_BIN:-$(command -v radp-worker 2>/dev/null || command -v python3 2>/dev/null || true)}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "❌ Node.js tidak ditemukan! Install Node.js v20+ atau set NODE_BIN."
  exit 1
fi
if [[ -z "$PY_BIN" || ! -x "$PY_BIN" ]]; then
  echo "❌ Python 3 tidak ditemukan! Install python3 atau set PY_BIN."
  exit 1
fi
ENV_FILE="$ROOT_DIR/.env"
VAULT_FILE="$ROOT_DIR/vault/wa_session.enc"
PIN_FILE="$ROOT_DIR/vault/.pin_lock"
cd "$ROOT_DIR"

FRESH=0
POSITIONAL=()
for arg in "$@"; do
  if [[ "$arg" == "--fresh" ]]; then
    FRESH=1
  else
    POSITIONAL+=("$arg")
  fi
done

RAW_PHONE="${POSITIONAL[0]:-}"
normalize_phone() {
  local d
  d="$(echo "$1" | tr -cd '0-9')"
  if [[ "$d" == 0* ]]; then d="62${d:1}"; fi
  echo "$d"
}

if [[ -z "$RAW_PHONE" ]]; then
  echo "========================================================"
  echo "  🛡️ WA Userbot — Pairing Code 8 Digit (Encrypted Vault)"
  echo "========================================================"
  read -r -p "Masukkan nomor WA kamu (contoh 62812xxxx / 0812xxxx): " RAW_PHONE
fi

PHONE="$(normalize_phone "$RAW_PHONE")"
if [[ ${#PHONE} -lt 9 ]]; then
  echo "❌ Nomor WhatsApp tidak valid: '$RAW_PHONE'"
  exit 1
fi

# Fail-closed Owner PIN Guard (prevents overwriting an active WA session without Owner PIN)
"$PY_BIN" - "$VAULT_FILE" "$PIN_FILE" <<'PYEOF'
import os, sys, json, hmac, getpass, hashlib, secrets

vault_file, pin_file = sys.argv[1], sys.argv[2]

def hpin(pin, salt_hex=None):
    salt = bytes.fromhex(salt_hex) if salt_hex else secrets.token_bytes(16)
    dk = hashlib.scrypt(pin.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return salt.hex(), dk.hex()

if not os.path.isfile(vault_file):
    print("🔒 Setup Owner PIN (mengunci ./pair.sh agar session WA tidak bisa ditimpa orang lain)")
    while True:
        p1 = getpass.getpass("   Buat Owner PIN (min 4 karakter): ").strip()
        if len(p1) < 4:
            print("   ⚠️ Minimal 4 karakter!")
            continue
        p2 = getpass.getpass("   Ulangi Owner PIN: ").strip()
        if p1 != p2:
            print("   ⚠️ PIN tidak cocok, ulangi!")
            continue
        s, h = hpin(p1)
        os.makedirs(os.path.dirname(pin_file), mode=0o700, exist_ok=True)
        with open(pin_file, "w", encoding="utf-8") as f:
            json.dump({"salt": s, "hash": h}, f)
        os.chmod(pin_file, 0o600)
        sys.exit(0)

print("🛡️ PERINGATAN: Session WA aktif SUDAH ADA di vault/wa_session.enc!")
if not os.path.isfile(pin_file):
    print("🚫 Overwrite DITOLAK! File PIN lock tidak ada (fail-closed).")
    sys.exit(1)
try:
    rec = json.load(open(pin_file, "r", encoding="utf-8"))
except Exception:
    print("🚫 File PIN lock rusak. Overwrite DITOLAK!")
    sys.exit(1)

for attempt in range(1, 4):
    entered = getpass.getpass(f"   Masukkan Owner PIN untuk menimpa session WA ({attempt}/3): ").strip()
    _, cand = hpin(entered, rec["salt"])
    if hmac.compare_digest(cand, rec["hash"]):
        print("✅ Owner PIN valid!")
        sys.exit(0)
    print("❌ PIN salah!")
print("🚫 3x PIN salah! Overwrite session WA DITOLAK.")
sys.exit(1)
PYEOF

touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
if grep -qE '^WA_PHONE_NUMBER=' "$ENV_FILE"; then
  sed -i "s|^WA_PHONE_NUMBER=.*|WA_PHONE_NUMBER=${PHONE}|" "$ENV_FILE"
else
  echo "WA_PHONE_NUMBER=${PHONE}" >> "$ENV_FILE"
fi

EXTRA_FLAG=""
if [[ "$FRESH" -eq 1 || -f "$VAULT_FILE" ]]; then
  EXTRA_FLAG="--fresh"
fi

echo "✅ Disimpan ke .env -> WA_PHONE_NUMBER=${PHONE}"
echo "⏳ Menghubungkan ke WhatsApp untuk meminta Kode Pairing 8 digit..."
exec "$NODE_BIN" "$ROOT_DIR/src/index.js" --pair "$PHONE" --pair-only $EXTRA_FLAG
