# Hardened WhatsApp Userbot + 1:1 HD Story Uploader

Userbot WhatsApp pribadi berbasis **Baileys v7 (LID-native)** dengan:
- **100% In-Memory Encrypted Vault (`vault/wa_session.enc`):** AES-256-GCM + Scrypt + per-installation random pepper (`vault/.pepper`) terikat ke **Canonical Path + Inode (`st_dev:st_ino`) + Machine-ID + UID + SHA-256 Code Integrity Seal** (0 file JSON auth polos di disk).
- **Owner PIN Guard** pada `pair.sh` (mencegah overwrite sesi tanpa PIN).
- **Upload Story / Status WA HD 1:1 (`.sw` / `.story`):** Zero re-encode untuk MP4 H.264/AAC ≤62 MB, lossless split >60s, **Smart Auto-Fit 2-Pass VBR (≤60 MB + auto-retry `BAD_FILE_SIZE`)** mempertahankan 100% resolusi & FPS asli (sampai 4K 120fps Level 6.1), integrasi 13-platform native scraper, dan **Multi-Media Picker** untuk link carousel/slideshow.
- **Fitur Userbot:** `.afk`, `.afkcd <detik>`, `.pmguard`, `.approve`, `.aigm`, `.aigr`, `.save` (termasuk view-once), `.tr`, `.calc`, `.del`, `.id`, `.kick`, `.hidetag`, `.tagall`, `.secstatus`, `.info`.

## Setup Cepat
```bash
cp .env.example .env && chmod 600 .env
npm install
./pair.sh 628NOMOR_WA_KAMU
sudo cp wa-ubot.service /etc/systemd/system/ && sudo systemctl daemon-reload
sudo systemctl enable --now wa-ubot.service
```
