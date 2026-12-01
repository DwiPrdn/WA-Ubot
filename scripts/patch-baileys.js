#!/usr/bin/env node
/**
 * Idempotent postinstall patch for @whiskeysockets/baileys:
 * Adds `stickerPackMessage -> 'sticker_pack'` to getMediaType() (from upstream Baileys PR #1561)
 * so native WhatsApp StickerPackMessage stanzas carry type="media" & mediatype="sticker_pack".
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const target = path.resolve(
  __dirname,
  "../node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js"
);

if (!fs.existsSync(target)) {
  console.log("[patch-baileys] messages-send.js not found, skipping.");
  process.exit(0);
}

const src = fs.readFileSync(target, "utf8");
if (src.includes("message.stickerPackMessage")) {
  console.log("[patch-baileys] stickerPackMessage already patched.");
  process.exit(0);
}

const anchor = `        else if (message.stickerMessage) {\n            return 'sticker';\n        }`;
const repl = `${anchor}\n        else if (message.stickerPackMessage) {\n            return 'sticker_pack';\n        }`;

if (!src.includes(anchor)) {
  console.warn("[patch-baileys] Anchor not found in messages-send.js (Baileys version changed?).");
  process.exit(0);
}

fs.writeFileSync(target, src.replace(anchor, repl), "utf8");
console.log("[patch-baileys] Patched messages-send.js with stickerPackMessage -> 'sticker_pack'!");
