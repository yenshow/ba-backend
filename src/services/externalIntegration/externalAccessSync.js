const { DateTime } = require("luxon");
const db = require("../../database/db");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");

const ZONE = "Asia/Taipei";
const workDaySql = "(q.event_time AT TIME ZONE 'Asia/Taipei')::date";
const closedDayEnd = "(date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei')";
const readyAccessEvent = `(q.source_kind <> 'door' OR EXISTS (
  SELECT 1 FROM isapi_access_events e WHERE e.id = q.source_id AND e.device_id IS NOT NULL
))`;

async function initializeQueue(query, config, daily) {
  if (config.access_queue_initialized) return;
  const now = DateTime.now().setZone(ZONE);
  // Preserve the existing cursor at cutover. Subsequent inserts are queued regardless of event time.
  await query(`
    WITH sources AS (
      SELECT 'door'::text AS kind, id, event_time FROM isapi_access_events
      UNION ALL
      SELECT 'face'::text, id, event_time FROM isapi_face_contrast_events
    ), seeded AS (
      INSERT INTO external_access_sync_queue (config_id, source_kind, source_id, event_time)
      SELECT $1, kind, id, event_time FROM sources
      WHERE CASE WHEN $2::timestamptz IS NULL THEN event_time >= $6::timestamptz
        ELSE event_time > $2 OR (event_time = $2 AND $3::text IS NOT NULL
          AND ((kind = $3 AND id > $4::bigint) OR (kind = 'face' AND $3 = 'door'))) END
      ON CONFLICT (config_id, source_kind, source_id) DO NOTHING
    )
    UPDATE external_sync_configs SET access_queue_initialized = TRUE,
      access_finalized_day = CASE WHEN $5 THEN ($2::timestamptz AT TIME ZONE 'Asia/Taipei')::date END
    WHERE id = $1`, [
    config.id, config.cursor_ts_text, config.cursor_source_kind, config.cursor_event_id, daily,
    (daily ? now.startOf("day").minus({ days: 1 }) : now.minus({ hours: 24 })).toISO(),
  ]);
}

function cursorFrom(entries) {
  const last = entries.at(-1);
  return last ? {
    timestamp: last.timestamp,
    id: last.source_id,
    sourceKind: last.source_kind,
  } : null;
}

async function loadAccessDelivery(query, config, adapter, { daily, limit }) {
  await initializeQueue(query, config, daily);
  const sourceQuery = async (sql, params) => {
    const converted = db.convertQueryParams(sql, params);
    return (await query(converted.sql, converted.params)).rows;
  };
  let day = null;
  if (daily) {
    await query(`UPDATE external_access_sync_queue q SET needs_review = TRUE
      FROM external_sync_configs c WHERE q.config_id = c.id AND c.id = $1 AND NOT q.needs_review
      AND ${readyAccessEvent}
      AND (${workDaySql} <= c.access_finalized_day OR EXISTS (
        SELECT 1 FROM external_access_sync_days d WHERE d.config_id = c.id AND d.work_day = ${workDaySql}
      ))`, [config.id]);
    const { rows: [next] } = await query(`SELECT ${workDaySql}::text AS day
      FROM external_access_sync_queue q WHERE q.config_id = $1 AND NOT needs_review
        AND ${readyAccessEvent} AND q.event_time < ${closedDayEnd}
      ORDER BY q.event_time LIMIT 1`, [config.id]);
    if (!next) return { events: [], cursor: null, progress: null, hasMore: false };
    day = DateTime.fromISO(next.day, { zone: ZONE });
  }

  const end = day ? day.plus({ days: 1 }).toISO() : new Date().toISOString();
  const start = day?.toISO() ?? null;
  await query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const { rows: candidates } = await query(`SELECT q.id, q.source_kind, q.source_id, q.event_time::text AS timestamp
      FROM external_access_sync_queue q WHERE q.config_id = $1 AND NOT needs_review
        AND ${readyAccessEvent}
        AND ($2::timestamptz IS NULL OR q.event_time >= $2) AND q.event_time < $3
      ORDER BY q.event_time, q.source_kind, q.source_id LIMIT $4`, [config.id, start, end, day ? null : limit + 1]);
    const entries = day ? candidates : candidates.slice(0, limit);
    let hasMore = candidates.length > entries.length;
    if (day) {
      const { rows: [later] } = await query(`SELECT EXISTS (
        SELECT 1 FROM external_access_sync_queue q WHERE q.config_id = $1 AND NOT needs_review
          AND ${readyAccessEvent} AND q.event_time >= $2 AND q.event_time < ${closedDayEnd}
      ) AS available`, [config.id, end]);
      hasMore = later.available;
    }
    let events = [];
    if (entries.length) {
      events = day ? await fetchDailyEvents(adapter, start, end, sourceQuery)
        : await adapter.fetchQueuedEvents(entries, sourceQuery);
    }
    await query("COMMIT");
    return {
      events,
      cursor: cursorFrom(entries),
      progress: { queueIds: entries.map(({ id }) => id), workDay: day?.toISODate() ?? null },
      hasMore,
    };
  } catch (error) {
    await query("ROLLBACK");
    throw error;
  }
}

function fetchDailyEvents(adapter, startTime, endTime, query) {
  return adapter.fetchForExport({ filter: { grain: "daily_first_last" }, startTime, endTime, limit: null, query });
}

async function previewLateAccessDay(adapter, value) {
  const day = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? DateTime.fromISO(value, { zone: ZONE }) : null;
  if (!day?.isValid) throwApiError(C.EXTERNAL_SYNC_VALIDATION_FAILED, "請提供有效的台北日期", { statusCode: 400 });

  return db.transaction(async (query) => {
    await query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const startTime = day.toJSDate();
    const endTime = day.plus({ days: 1 }).toJSDate();
    const [{ available }] = await query(`SELECT EXISTS (
      SELECT 1 FROM external_access_sync_queue q JOIN external_sync_configs c ON c.id = q.config_id
      WHERE c.event_type = 'access_control' AND c.archived_at IS NULL AND q.needs_review
        AND q.event_time >= ? AND q.event_time < ?
    ) AS available`, [startTime, endTime]);
    if (!available) throwApiError(C.NOT_FOUND, "該日沒有待核對的晚入庫事件", { statusCode: 404 });

    const events = await fetchDailyEvents(adapter, startTime, endTime, query);
    const employees = new Map();
    for (const event of events) {
      const key = event.employeeId;
      const current = employees.get(key);
      if (current) current.lastAt = event.timestamp;
      else employees.set(key, { employeeId: key, firstAt: event.timestamp, lastAt: event.timestamp });
    }
    return { day: value, employees: [...employees.values()] };
  }, null);
}

module.exports = { loadAccessDelivery, previewLateAccessDay };
