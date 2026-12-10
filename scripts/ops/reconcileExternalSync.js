const db = require("../../src/database/db");
const {
  getPendingDelivery,
  resolvePendingDelivery,
} = require("../../src/services/externalIntegration/externalSyncService");

async function main(args) {
  if (![1, 3].includes(args.length)) {
    throw new Error("用法：node scripts/ops/reconcileExternalSync.js <eventType> [<runId> delivered|retry]");
  }
  const [eventType, runId, outcome] = args;
  if (runId) {
    await resolvePendingDelivery(eventType, runId, outcome);
    console.log(`已處理外庫對接批次 ${runId}（${outcome}）`);
    return;
  }
  const pending = await getPendingDelivery(eventType);
  if (!pending) {
    console.log("目前無待確認的外庫對接批次");
    return;
  }
  const { id, row_count, started_at, pending_delivery } = pending;
  console.log(JSON.stringify({ id, row_count, started_at, ...pending_delivery }, null, 2));
}

main(process.argv.slice(2))
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => db.close());
