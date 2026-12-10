const db = require("../../database/db");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");

const lockKey = "hashtext('ba.external_sync'), hashtext($1)";
const pendingSql = `
  SELECT l.id, l.row_count, l.started_at, l.pending_delivery
  FROM external_sync_run_logs l
  JOIN external_sync_configs c ON c.id = l.config_id
  WHERE c.event_type = $1 AND l.pending_delivery IS NOT NULL`;

const getPendingDelivery = async (eventType, query = db.pool.query.bind(db.pool)) =>
  (await query(pendingSql, [eventType])).rows[0] ?? null;

async function withDeliveryLock(eventType, work, onBusy) {
  const client = await db.pool.connect();
  const query = client.query.bind(client);
  let locked = false;
  let discard = false;
  const onError = () => { discard = true; };
  client.on("error", onError);
  try {
    try {
      const { rows } = await query(`SELECT pg_try_advisory_lock(${lockKey}) AS locked`, [eventType]);
      locked = rows[0].locked;
    } catch (error) {
      discard = true;
      throw error;
    }
    return locked ? await work(query) : onBusy();
  } finally {
    if (locked && !discard) {
      try {
        await query(`SELECT pg_advisory_unlock(${lockKey})`, [eventType]);
      } catch {
        discard = true;
      }
    }
    client.removeListener("error", onError);
    client.release(discard);
  }
}

async function withConfigChange(eventType, work) {
  return db.transaction(async (query) => {
    const [row] = await query(`SELECT pg_try_advisory_xact_lock(${lockKey}) AS locked`, [eventType]);
    if (!row.locked) throwApiError(C.CONFLICT, "此外庫對接作業執行中，請稍後再試");
    const [pending] = await query(pendingSql, [eventType]);
    if (pending) throwApiError(C.CONFLICT, `外庫對接批次 ${pending.id} 待確認，請先處理再變更設定`);
    return work(query);
  });
}

async function completeDelivery(query, runId, rowCount, cursor) {
  // 游標與執行紀錄由同一個 SQL statement 提交。
  await query(
    `WITH completed AS (
       UPDATE external_sync_run_logs
       SET finished_at = CURRENT_TIMESTAMP, success = TRUE,
           row_count = $2, error_message = NULL, pending_delivery = NULL
       WHERE id = $1
       RETURNING config_id
     )
     UPDATE external_sync_configs
     SET cursor_ts = $3::timestamptz, cursor_event_id = $4, cursor_source_kind = $5
     WHERE id IN (SELECT config_id FROM completed) AND $3::timestamptz IS NOT NULL`,
    [runId, rowCount, cursor?.timestamp ?? null, cursor?.id ?? null, cursor?.sourceKind ?? null],
  );
}

module.exports = { getPendingDelivery, withDeliveryLock, withConfigChange, completeDelivery };
