#!/usr/bin/env bash
set -euo pipefail

# Standalone CLI wrapper around plendes-wa's zero-sudo multi-client provisioner
# Usage:
#   ./spawn-client.sh add <628xxx> <lite|full> [days=30]
#   ./spawn-client.sh list
#   ./spawn-client.sh tier <628xxx> <lite|full>
#   ./spawn-client.sh stop|start|restart <628xxx>
#   ./spawn-client.sh del <628xxx>

NODE_BIN="/home/whyuxxx/.nvm/versions/node/v24.21.0/bin/node"
PLENDES_DIR="/home/whyuxxx/plendes-wa"

CMD="${1:-help}"
shift || true

cd "$PLENDES_DIR"
"$NODE_BIN" --input-type=module - "$CMD" "$@" <<'EOF'
import {
  scaffoldClientInstance,
  updateClientTier,
  startClientService,
  stopClientService,
  restartClientService,
  getClientRuntimeInfo,
  destroyClientInstance,
  logoutClientSession,
  hasClientVault,
} from "./src/rental/provisioner.js";
import {
  normalizePhone,
  upsertClient,
  listClients,
  removeClientRecord,
  daysRemaining,
  formatDateWIB,
} from "./src/rental/store.js";

const [cmd, a1, a2, a3] = process.argv.slice(2);

if (cmd === "add") {
  const phone = normalizePhone(a1);
  const tier = (a2 || "full").toLowerCase();
  const days = Math.max(1, parseInt(a3 || "30", 10) || 30);
  if (!phone || !["lite", "full"].includes(tier)) {
    console.error("Usage: ./spawn-client.sh add <628xxx> <lite|full> [days=30]");
    process.exit(1);
  }
  const res = await scaffoldClientInstance(phone, { tier });
  const exp = Date.now() + days * 24 * 60 * 60 * 1000;
  upsertClient(phone, { tier, status: hasClientVault(phone) ? "active" : "pairing", expiresAt: exp });
  console.log(`✅ Scaffolded ${res.serviceName} (${res.tier.toUpperCase()}) at ${res.dir}`);
  console.log(`   Expired : ${formatDateWIB(exp)}`);
  console.log(`   Pair CLI: cd ${res.dir} && ./pair.sh ${phone}`);
  console.log(`   Or in WA: /pair ${phone}`);
} else if (cmd === "list") {
  const all = listClients();
  if (!all.length) {
    console.log("Belum ada client terdaftar.");
  } else {
    for (const c of all) {
      const rt = await getClientRuntimeInfo(c.phone);
      console.log(
        `+${c.phone} | tier=${c.tier.toUpperCase()} | state=${rt.state} | ram=${rt.memMb}MB | vault=${rt.hasVault ? "OK" : "NO"} | rem=${daysRemaining(c.expiresAt)}d`
      );
    }
  }
} else if (cmd === "tier") {
  const phone = normalizePhone(a1);
  const tier = (a2 || "").toLowerCase();
  if (!phone || !["lite", "full"].includes(tier)) {
    console.error("Usage: ./spawn-client.sh tier <628xxx> <lite|full>");
    process.exit(1);
  }
  const r = await updateClientTier(phone, tier);
  upsertClient(phone, { tier });
  console.log(`✅ Updated +${phone} tier -> ${tier.toUpperCase()} (restarted=${r.restarted})`);
} else if (cmd === "start" || cmd === "stop" || cmd === "restart") {
  const phone = normalizePhone(a1);
  if (!phone) { console.error(`Usage: ./spawn-client.sh ${cmd} <628xxx>`); process.exit(1); }
  if (cmd === "start") { await startClientService(phone); upsertClient(phone, { status: "active", pausedAt: 0 }); }
  if (cmd === "stop") { await stopClientService(phone); upsertClient(phone, { status: "paused", pausedAt: Date.now() }); }
  if (cmd === "restart") { await restartClientService(phone); }
  console.log(`✅ ${cmd} wa-client-${phone}.service OK`);
} else if (cmd === "putus") {
  const phone = normalizePhone(a1);
  if (!phone) { console.error("Usage: ./spawn-client.sh putus <628xxx> [keep]"); process.exit(1); }
  const lo = await logoutClientSession(phone);
  if (a2 === "keep") {
    upsertClient(phone, { status: "pairing", pausedAt: Date.now() });
    console.log(`🔌 Logged out +${phone} (status=${lo.status || lo.reason}, kept record)`);
  } else {
    await destroyClientInstance(phone);
    removeClientRecord(phone);
    console.log(`🔌 Logged out & destroyed wa-client-${phone} (status=${lo.status || lo.reason})`);
  }
} else if (cmd === "del") {
  const phone = normalizePhone(a1);
  if (!phone) { console.error("Usage: ./spawn-client.sh del <628xxx>"); process.exit(1); }
  await logoutClientSession(phone).catch(() => {});
  await destroyClientInstance(phone);
  removeClientRecord(phone);
  console.log(`🗑️ Logged out & deleted wa-client-${phone} completely.`);
} else {
  console.log("Usage:");
  console.log("  ./spawn-client.sh add <628xxx> <lite|full> [days=30]");
  console.log("  ./spawn-client.sh list");
  console.log("  ./spawn-client.sh tier <628xxx> <lite|full>");
  console.log("  ./spawn-client.sh start|stop|restart <628xxx>");
  console.log("  ./spawn-client.sh del <628xxx>");
}
EOF
