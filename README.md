# WA-Ubot — Hardened WhatsApp Userbot + True 1:1 HD Story Uploader

[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Baileys v7](https://img.shields.io/badge/WhatsApp-Baileys%20v7%20LID--Native-25D366?logo=whatsapp&logoColor=white)](https://github.com/WhiskeySockets/Baileys)
[![Encryption](https://img.shields.io/badge/Vault-AES--256--GCM%20%2B%20Scrypt-red?logo=letsencrypt&logoColor=white)](#security-architecture)
[![HD Story](https://img.shields.io/badge/Story-1%3A1%20HD%20%2F%204K%20120fps-blueviolet)](#true-11-hd-story-uploader)

A security-hardened personal WhatsApp Userbot built on **Baileys v7 (LID-native)** featuring a zero-plaintext encrypted in-memory session vault, a **True 1:1 HD WhatsApp Story Uploader** (bypassing mobile pre-compression up to 4K 120fps), and an authenticated localhost bridge for sending **Native WhatsApp Sticker Packs (`stickerPackMessage`)**.

---

## Security Architecture

- **100% In-Memory Encrypted Auth Vault (`vault/wa_session.enc`)**: Zero plaintext `creds.json` or Signal pre-key JSON files ever touch disk.
- **Multi-Factor Cryptographic Seal**: Encrypted with **AES-256-GCM + Scrypt (`N=16384`)** using a per-installation 32-byte random pepper (`vault/.pepper`, mode `0600`) bound to:
  - Canonical installation path (`realpath`)
  - Filesystem device & inode (`st_dev:st_ino`) — defeats `cp` / `mv` cloning
  - Host `/etc/machine-id` & Linux `UID`
  - **SHA-256 Code Integrity Hash** across `src/{vault,storyHd,stickerPack,userbot,index}.js`
- **Fail-Closed Owner PIN Guard**: `./pair.sh` requires an Owner PIN (Scrypt-hashed in `vault/.pin_lock`) before overwriting an active session.

---

## True 1:1 HD Story Uploader (`.sw` / `.story`)

- **Tier 1 — Zero Re-Encode (`-c copy`)**: H.264 (`yuv420p`) + AAC MP4 ≤ 62 MB and JPG/PNG photos ≤ 15 MB are uploaded bit-for-bit identically (`0%` quality loss).
- **Tier 2 — Lossless Auto-Split**: Videos > 60 seconds are automatically split into ~59s slides via `-c copy`.
- **Tier 3 — Smart Auto-Fit 2-Pass VBR (≤ 60 MB)**: Oversized videos (> 62 MB, e.g., 4K camera footage or 4K 120fps edits) are automatically 2-pass VBR fitted under WhatsApp's CDN cap while **preserving 100% original resolution and original FPS** (auto-selecting H.264 Level `4.2` / `5.1` / `5.2` / `6.1`), backed by an automatic `BAD_FILE_SIZE` retry ladder (`45 MB → 28 MB → 15 MB`).
- **13-Platform Scraper Integration & Multi-Media Picker**: `.sw <url> [4k|1080p] [caption]` downloads directly via your local media worker; carousels/slideshows open an interactive picker (`1`, `1-3`, `1, 4`, `all`).
- **Auto-Sync Story Revoke & `.swrm`**: Deleting a ubot-uploaded Story on your phone automatically mirrors the `REVOKE` from the companion device across the full `statusJidList`, or delete anytime with `.swrm` / replying `.del` to the confirmation message.

---

## Native WhatsApp Sticker Pack Bridge (`127.0.0.1:18766`)

Includes a zero-dependency pure-JS `stickerPackMessage` builder (`src/stickerPack.js`, HKDF `WhatsApp Sticker Pack Keys` + `/mms/sticker-pack` & `/mms/thumbnail-sticker-pack`) exposed strictly over `127.0.0.1` with timing-safe `X-Bridge-Secret` authentication — allowing your Telegram bot to push full **Native WhatsApp Sticker Packs** directly to your Message Yourself chat (1-tap **Add** in WhatsApp, no third-party Sticker Maker app needed, native multi-device sync).

---

## Command Reference

- **HD Story**: `.sw [caption]` / `.story`, `.swlist`, `.swmode all|custom`, `.swadd <num>`, `.swdel <num>`, `.swrm [list|all|<no>]`
- **AFK & PM Guard**: `.afk [reason]`, `.afkcd <sec>`, `.pmguard on|off`, `.approve`, `.disapprove`, `.list`
- **AI & Utilities**: `.aigm <prompt>`, `.aigr <prompt>`, `.setstyle <style|reset>`, `.statusai`, `.save` (supports view-once media), `.tr [lang] [text]`, `.calc <expr>`, `.del`, `.id`, `.ping`, `.info`, `.secstatus`
- **Group Tools**: `.kick`, `.hidetag <text>`, `.tagall [text]`

---

## Quick Start

### 1. Automated Setup & Dependency Check
```bash
git clone https://github.com/DwiPrdn/WA-Ubot.git ~/wa-ubot
cd ~/wa-ubot
chmod +x install.sh
./install.sh          # auto-installs FFmpeg, WebP, Node v24 (NVM), npm packages & Baileys patch
# Or validate an existing installation (read-only):
./install.sh --check
```

Manual steps (if preferred):
```bash
cp .env.example .env && chmod 600 .env
npm install                   # automatically applies Baileys sticker_pack postinstall patch
```

### 2. Configure `.env` & Pair WhatsApp
Fill in `WA_PHONE_NUMBER`, `GEMINI_KEYS`, `WORKER_SECRET` (same secret as Plendes-WA Python worker), and optional `IG_BRIDGE_URL`/`IG_BRIDGE_SECRET` in `.env`, then pair:
```bash
./pair.sh 628YOUR_WA_NUMBER
# Or pair via QR Code:
./pair.sh --qr
```

### 3. Run 24/7 with `systemd`
Install & enable background execution (auto-detects existing systemd service name & bridge port conflicts for multi-user VPS hosting):
```bash
./setup-service.sh              # interactive (auto-suggests unique name if wa-ubot.service already exists)
# Or without sudo (user-level systemd):
./setup-service.sh --user
# Or explicit custom name:
./setup-service.sh --name wa-ubot-alice -y
```

Check live logs & validate anytime:
```bash
./install.sh --check
sudo journalctl -u wa-ubot.service -f
```
