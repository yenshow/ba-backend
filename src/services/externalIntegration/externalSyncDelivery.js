const db = require("../../database/db");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");

const lockKey = "hashtext('ba.external_sync'), hashtext($1)";
const pendingSql = `
  SELECT l.id, l.row_count, l.started_at, l.finished_at, l.pending_delivery
  FROM external_sync_run_logs l
  JOIN external_sync_configs c ON c.id = l.config_id
  WHERE c.event_type = $1 AND l.pending_delivery IS NOT NULL
  ORDER BY l.id LIMIT 1`;

const getPendingDelivery = async (eventType, query = db.pool.query.bind(db.pool)) =>
  (await query(pendingSql, [eventType])).rows[0] ?? null;

async function getDeliveryHistory(eventType) {
  const { rows: [history] } = await db.pool.query(
    `WITH config AS (
       SELECT id, cursor_ts FROM active_external_sync_configs WHERE event_type = $1
     ), pending AS (${pendingSql}), recent AS (
       SELECT l.id::text AS id, l.started_at AS "startedAt", l.finished_at AS "finishedAt",
              l.success, l.row_count AS "rowCount", l.error_message AS "errorMessage",
              l.pending_delivery IS NOT NULL AS "hasPendingDelivery"
       FROM external_sync_run_logs l JOIN config c ON c.id = l.config_id
       ORDER BY l.started_at DESC, l.id DESC LIMIT 20
     )
     SELECT c.cursor_ts AS "syncedThrough",
       (SELECT jsonb_build_object('rowCount', count(*), 'oldestDay', min((event_time AT TIME ZONE 'Asia/Taipei')::date))
        FROM external_access_sync_queue WHERE config_id = c.id AND needs_review HAVING count(*) > 0) AS "lateReview",
       (SELECT jsonb_build_object('finishedAt', l.finished_at, 'rowCount', l.row_count)
        FROM external_sync_run_logs l WHERE l.config_id = c.id AND l.success
        ORDER BY l.started_at DESC, l.id DESC LIMIT 1) AS "lastSuccess",
       (SELECT jsonb_build_object('id', id::text, 'rowCount', row_count) FROM pending) AS "pendingRun",
       COALESCE((SELECT jsonb_agg(recent ORDER BY "startedAt" DESC, id::bigint DESC) FROM recent), '[]') AS runs,
       EXISTS (
         SELECT 1 FROM pg_locks l
         CROSS JOIN (SELECT ${lockKey}) AS k(namespace, event_type)
         WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
           AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND l.classid = ((k.namespace::bigint & 4294967295)::oid)
           AND l.objid = ((k.event_type::bigint & 4294967295)::oid)
       ) AS "lockHeld"
     FROM config c`,
    [eventType],
  );
  if (!history) throwApiError(C.NOT_FOUND, "找不到資料庫對接設定", { statusCode: 404 });

  const { runs, lockHeld, pendingRun, lastSuccess, syncedThrough, lateReview } = history;
  const activeRunId = lockHeld && !runs[0]?.finishedAt ? runs[0]?.id : null;
  return {
    syncedThrough,
    lastSuccess,
    lateReview,
    pendingConfirmation: pendingRun && pendingRun.id !== activeRunId ? pendingRun : null,
    runs: runs.map(({ hasPendingDelivery, success, ...run }) => {
      let status;
      if (success) status = run.rowCount ? "success" : "empty";
      else if (run.id === activeRunId) status = "running";
      else if (hasPendingDelivery) status = "pending_confirmation";
      else status = run.finishedAt ? "failed" : "interrupted";
      return { ...run, status };
    }),
  };
}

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

async function completeDelivery(query, runId, rowCount, cursor, progress) {
  // 執行結果、佇列確認與游標一起提交，包含維運確認已送達的批次。
  await query(
    `WITH completed AS (
       UPDATE external_sync_run_logs
       SET finished_at = CURRENT_TIMESTAMP, success = TRUE,
           row_count = $2, error_message = NULL, pending_delivery = NULL
       WHERE id = $1
       RETURNING config_id
     ), removed AS (
       DELETE FROM external_access_sync_queue q USING completed c
       WHERE q.config_id = c.config_id AND q.id = ANY($6::bigint[])
     ), closed AS (
       INSERT INTO external_access_sync_days(config_id, work_day)
       SELECT config_id, $7::date FROM completed WHERE $7::date IS NOT NULL AND $2 > 0 ON CONFLICT DO NOTHING
     )
     UPDATE external_sync_configs
     SET cursor_ts = $3::timestamptz, cursor_event_id = $4, cursor_source_kind = $5
     WHERE id IN (SELECT config_id FROM completed) AND $3::timestamptz IS NOT NULL
       AND (cursor_ts IS NULL OR cursor_ts < $3::timestamptz OR (cursor_ts = $3::timestamptz AND
         (COALESCE(cursor_source_kind, ''), COALESCE(cursor_event_id, 0)) <=
         (COALESCE($5::text, ''), COALESCE($4::bigint, 0))))`,
    [runId, rowCount, cursor?.timestamp ?? null, cursor?.id ?? null, cursor?.sourceKind ?? null,
      progress?.queueIds ?? [], progress?.workDay ?? null],
  );
}

async function failDelivery(query, runId, error, writingTo) {
  // These PostgreSQL errors reject the INSERT. A connection or local commit error has an unknown outcome.
  const rejectedTarget = writingTo === "postgres" && (error?.code === "42703" || error?.code === "42P01");
  const message = error?.message || String(error);
  await query(
    `UPDATE external_sync_run_logs
     SET finished_at = CURRENT_TIMESTAMP, error_message = $2,
         pending_delivery = CASE WHEN $3::boolean THEN NULL ELSE pending_delivery END
     WHERE id = $1 AND success = FALSE`,
    [runId, rejectedTarget ? `外庫目標表或映射欄位不存在。${message}` : message,
      rejectedTarget || error?.deliveryRolledBack === true],
  );
}

module.exports = { getPendingDelivery, getDeliveryHistory, withDeliveryLock, withConfigChange, completeDelivery, failDelivery };
