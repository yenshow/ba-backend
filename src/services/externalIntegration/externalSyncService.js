const { Client: PgClient } = require("pg");
const mysql = require("mysql2/promise");
const mssql = require("mssql");
const db = require("../../database/db");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const { encryptSecret, decryptSecret } = require("../../utils/secretCrypto");
const { getAdapter, requireEventType, listEventTypes } = require("./eventTypeRegistry");
const { normalizeOptionsGrain } = require("./eventAdapters");
const replaceFieldMappings = require("./replaceFieldMappings");
const {
  getPendingDelivery, withDeliveryLock, withConfigChange, completeDelivery,
} = require("./externalSyncDelivery");
const syncLogger = require("../../utils/logger").createLogger("externalSync");
const EXTERNAL_QUERY_TIMEOUT_MS = 20_000;
const {
  PUSH_MODE_FIXED,
  PUSH_MODE_REALTIME,
  MIN_PUSH_INTERVAL_SECONDS,
  MAX_PUSH_INTERVAL_SECONDS,
  normalizePushMode,
} = require("./exportSchedule");

function parseOptionsJson(rawOptions) {
  if (rawOptions != null && typeof rawOptions === "object" && !Array.isArray(rawOptions)) {
    return { ...rawOptions };
  }
  if (typeof rawOptions === "string" && rawOptions.trim()) {
    try {
      const parsed = JSON.parse(rawOptions);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch (_e) {
      /* ignore */
    }
  }
  return {};
}

function normalizeDbType(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "postgres" || v === "sqlserver" || v === "mysql") return v;
  return "";
}

function requireNonEmpty(value, name) {
  const v = String(value ?? "").trim();
  if (!v) {
    throwApiError(C.VALIDATION_CUSTOM, `${name} 為必填`, { statusCode: 400 });
  }
  return v;
}

function requirePort(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || n > 65535) {
    throwApiError(C.VALIDATION_CUSTOM, "Port 必須為 1–65535", { statusCode: 400 });
  }
  return Math.trunc(n);
}

function requirePushTime(value) {
  const v = String(value ?? "").trim();
  if (!/^\d{2}:\d{2}$/.test(v)) {
    throwApiError(C.VALIDATION_CUSTOM, "推播時間格式必須為 HH:mm", { statusCode: 400 });
  }
  return v;
}

function requirePushIntervalSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throwApiError(C.VALIDATION_CUSTOM, "推播間隔必須為數字", { statusCode: 400 });
  }
  const sec = Math.trunc(n);
  if (sec < MIN_PUSH_INTERVAL_SECONDS || sec > MAX_PUSH_INTERVAL_SECONDS) {
    throwApiError(
      C.VALIDATION_CUSTOM,
      `推播間隔必須介於 ${MIN_PUSH_INTERVAL_SECONDS} 秒～${MAX_PUSH_INTERVAL_SECONDS / 60} 分鐘`,
      { statusCode: 400 },
    );
  }
  return sec;
}

function resolvePushSchedule(payload) {
  const pushMode = normalizePushMode(payload.pushMode);
  if (!pushMode) {
    throwApiError(C.VALIDATION_CUSTOM, "推播方式不正確", { statusCode: 400 });
  }
  if (pushMode === PUSH_MODE_REALTIME) {
    return {
      pushMode,
      pushTime: null,
      pushIntervalSeconds: requirePushIntervalSeconds(payload.pushIntervalSeconds),
    };
  }
  return {
    pushMode,
    pushTime: requirePushTime(payload.pushTime),
    pushIntervalSeconds: null,
  };
}

function validateMappings(adapter, mappings) {
  if (!mappings || typeof mappings !== "object" || Array.isArray(mappings)) {
    throwApiError(C.VALIDATION_CUSTOM, "mappings 必須為物件", { statusCode: 400 });
  }

  for (const field of adapter.catalog) {
    if (!field.required) continue;
    const cfg = mappings[field.key];
    if (!cfg || typeof cfg !== "object") {
      throwApiError(C.VALIDATION_CUSTOM, `${field.label} 欄位映射為必填`, {
        statusCode: 400,
      });
    }
    if (!String(cfg.targetColumn ?? "").trim()) {
      throwApiError(C.VALIDATION_CUSTOM, `${field.label} 的第三方欄位名為必填`, {
        statusCode: 400,
      });
    }
  }

  for (const [fieldKey, cfg] of Object.entries(mappings)) {
    const catalog = adapter.getFieldByKey(fieldKey);
    if (!catalog) {
      throwApiError(C.VALIDATION_CUSTOM, `不支援的欄位: ${fieldKey}`, {
        statusCode: 400,
      });
    }
    if (cfg == null || typeof cfg !== "object") {
      throwApiError(C.VALIDATION_CUSTOM, `欄位 ${catalog.label} 映射格式不正確`, {
        statusCode: 400,
      });
    }
    if (!String(cfg.targetColumn ?? "").trim()) {
      throwApiError(
        C.VALIDATION_CUSTOM,
        `欄位「${catalog.label}」的第三方欄位名不可為空`,
        { statusCode: 400 },
      );
    }
    if (catalog.requiresFormat && !String(cfg.format ?? "").trim()) {
      throwApiError(C.VALIDATION_CUSTOM, `欄位「${catalog.label}」必須設定格式`, {
        statusCode: 400,
      });
    }
  }
}

async function connectExternalDb({ dbType, host, port, database, username, password }) {
  const onConnectionError = (error) => {
    syncLogger.warn("外庫連線中斷", { dbType, code: error.code });
  };
  if (dbType === "postgres") {
    const client = new PgClient({
      host,
      port,
      database,
      user: username,
      password,
      connectionTimeoutMillis: 10000,
      query_timeout: EXTERNAL_QUERY_TIMEOUT_MS,
    });
    client.on("error", onConnectionError);
    await client.connect();
    return { type: "postgres", client };
  }
  if (dbType === "mysql") {
    const conn = await mysql.createConnection({
      host,
      port,
      database,
      user: username,
      password,
      connectTimeout: 10000,
    });
    conn.on("error", onConnectionError);
    return { type: "mysql", client: conn };
  }
  if (dbType === "sqlserver") {
    const pool = new mssql.ConnectionPool({
      server: host,
      port,
      user: username,
      password,
      database,
      options: { encrypt: false, trustServerCertificate: true },
      connectionTimeout: 10000,
      requestTimeout: EXTERNAL_QUERY_TIMEOUT_MS,
    });
    pool.on("error", onConnectionError);
    await pool.connect();
    return { type: "sqlserver", client: pool };
  }
  throw new Error(`不支援的 dbType: ${dbType}`);
}

async function closeExternalDb(conn) {
  if (!conn) return;
  if (conn.type === "postgres") await conn.client.end().catch(() => {});
  else if (conn.type === "mysql") conn.client.destroy();
  else if (conn.type === "sqlserver") await conn.client.close().catch(() => {});
}

function buildInsertStatement(dbType, tableName, columns, rowCount) {
  if (dbType === "postgres") {
    const cols = columns.map((c) => `"${c.replaceAll("\"", "\"\"")}"`).join(", ");
    const values = [];
    let idx = 1;
    for (let r = 0; r < rowCount; r += 1) {
      values.push(`(${columns.map(() => `$${idx++}`).join(", ")})`);
    }
    return { sql: `INSERT INTO ${tableName} (${cols}) VALUES ${values.join(", ")}` };
  }
  if (dbType === "mysql") {
    const cols = columns.map((c) => `\`${c.replaceAll("`", "``")}\``).join(", ");
    const values = [];
    for (let r = 0; r < rowCount; r += 1) {
      values.push(`(${columns.map(() => "?").join(", ")})`);
    }
    return { sql: `INSERT INTO ${tableName} (${cols}) VALUES ${values.join(", ")}` };
  }
  if (dbType === "sqlserver") {
    const cols = columns.map((c) => `[${c.replaceAll("]", "]]")}]`).join(", ");
    const values = [];
    let idx = 1;
    for (let r = 0; r < rowCount; r += 1) {
      values.push(`(${columns.map(() => `@p${idx++}`).join(", ")})`);
    }
    return { sql: `INSERT INTO ${tableName} (${cols}) VALUES ${values.join(", ")}` };
  }
  throw new Error(`不支援的 dbType: ${dbType}`);
}

async function insertRows(conn, tableName, columns, rows) {
  if (!rows.length) return;
  const stmt = buildInsertStatement(conn.type, tableName, columns, rows.length);
  const flat = rows.flat();
  if (conn.type === "postgres") await conn.client.query(stmt.sql, flat);
  else if (conn.type === "mysql") {
    await conn.client.query({ sql: stmt.sql, timeout: EXTERNAL_QUERY_TIMEOUT_MS }, flat);
  }
  else {
    const request = conn.client.request();
    flat.forEach((v, i) => request.input(`p${i + 1}`, v));
    await request.query(stmt.sql);
  }
}

async function testExternalDbConnection(opts) {
  const conn = await connectExternalDb(opts);
  try {
    if (conn.type === "postgres") await conn.client.query("SELECT 1");
    else if (conn.type === "mysql") {
      await conn.client.query({ sql: "SELECT 1", timeout: EXTERNAL_QUERY_TIMEOUT_MS });
    }
    else await conn.client.request().query("SELECT 1");
  } finally {
    await closeExternalDb(conn);
  }
}

function mapConfigRow(config, mapRows) {
  const mappings = {};
  for (const r of mapRows || []) {
    mappings[r.field_key] = {
      targetColumn: r.target_column,
      format: r.format ?? "",
    };
  }
  const options = parseOptionsJson(config.options_json);
  const pushMode = normalizePushMode(config.push_mode) || PUSH_MODE_FIXED;
  const pushTimeRaw =
    config.push_time != null ? String(config.push_time).slice(0, 5) : "";
  const intervalRaw = Number(config.push_interval_seconds);
  return {
    id: config.id,
    eventType: config.event_type,
    pushMode,
    pushTime: pushMode === PUSH_MODE_FIXED ? pushTimeRaw : "",
    pushIntervalSeconds:
      pushMode === PUSH_MODE_REALTIME && Number.isFinite(intervalRaw)
        ? Math.trunc(intervalRaw)
        : null,
    dbType: config.db_type,
    host: config.host,
    port: config.port,
    database: config.database_name,
    username: config.username,
    password: "",
    targetTable: config.target_table,
    mappings,
    options,
    updatedAt: config.updated_at,
  };
}

async function getConfig(eventType = "access_control") {
  const type = requireEventType(eventType);
  const rows = await db.query(
    "SELECT * FROM active_external_sync_configs WHERE event_type = ? LIMIT 1",
    [type],
  );
  const config = rows?.[0] ?? null;
  if (!config) return null;
  const mapRows = await db.query(
    "SELECT field_key, target_column, format FROM external_sync_field_mappings WHERE config_id = ? ORDER BY sort_order ASC, id ASC",
    [config.id],
  );
  return mapConfigRow(config, mapRows);
}

async function listConfigs() {
  const rows = await db.query(
    "SELECT * FROM active_external_sync_configs ORDER BY event_type ASC",
  );
  if (!rows?.length) return [];
  const ids = rows.map((r) => r.id);
  const mapRows = await db.query(
    `SELECT config_id, field_key, target_column, format
     FROM external_sync_field_mappings WHERE config_id IN (${ids.map(() => "?").join(",")})
     ORDER BY config_id ASC, sort_order ASC, id ASC`,
    ids,
  );
  const byConfig = new Map();
  for (const r of mapRows || []) {
    if (!byConfig.has(r.config_id)) byConfig.set(r.config_id, []);
    byConfig.get(r.config_id).push(r);
  }
  return rows.map((cfg) => mapConfigRow(cfg, byConfig.get(cfg.id) || []));
}

async function upsertConfig(payload) {
  const eventType = requireEventType(payload.eventType);
  const adapter = getAdapter(eventType);
  const dbType = normalizeDbType(payload.dbType);
  if (!dbType) {
    throwApiError(C.VALIDATION_CUSTOM, "資料庫類型不正確", { statusCode: 400 });
  }

  const { pushMode, pushTime, pushIntervalSeconds } = resolvePushSchedule(payload);
  const host = requireNonEmpty(payload.host, "伺服器 IP/網域");
  const port = requirePort(payload.port);
  const databaseName = requireNonEmpty(payload.database, "資料庫名稱");
  const username = requireNonEmpty(payload.username, "使用者名稱");
  const targetTable = requireNonEmpty(payload.targetTable, "第三方資料庫表格名稱");
  validateMappings(adapter, payload.mappings);

  const optionsJson = normalizeOptionsGrain(
    adapter,
    parseOptionsJson(payload.options),
  );

  return withConfigChange(eventType, async (q) => {
    const passwordRaw = String(payload.password ?? "").trim();
    let passwordEnc;
    if (passwordRaw) {
      passwordEnc = encryptSecret(passwordRaw);
    } else {
      const [existing] = await q(
        "SELECT password_enc FROM active_external_sync_configs WHERE event_type = ?",
        [eventType],
      );
      passwordEnc = existing?.password_enc;
      if (!passwordEnc) throwApiError(C.VALIDATION_CUSTOM, "密碼為必填", { statusCode: 400 });
    }
    const upsertRows = await q(
      `
        INSERT INTO external_sync_configs
          (event_type, push_mode, push_time, push_interval_seconds, db_type, host, port, database_name, username, password_enc, target_table, options_json)
        VALUES
          (?, ?, ?::time, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
        ON CONFLICT (event_type) WHERE archived_at IS NULL DO UPDATE
        SET push_mode = EXCLUDED.push_mode,
            push_time = EXCLUDED.push_time,
            push_interval_seconds = EXCLUDED.push_interval_seconds,
            db_type = EXCLUDED.db_type,
            host = EXCLUDED.host,
            port = EXCLUDED.port,
            database_name = EXCLUDED.database_name,
            username = EXCLUDED.username,
            password_enc = EXCLUDED.password_enc,
            target_table = EXCLUDED.target_table,
            options_json = EXCLUDED.options_json,
            updated_at = CURRENT_TIMESTAMP
        RETURNING id
      `,
      [
        eventType,
        pushMode,
        pushTime,
        pushIntervalSeconds,
        dbType,
        host,
        port,
        databaseName,
        username,
        passwordEnc,
        targetTable,
        JSON.stringify(optionsJson),
      ],
    );
    const configId = upsertRows?.[0]?.id;
    if (!configId) {
      throwApiError(C.INTERNAL_ERROR, "儲存資料庫對接設定失敗", { statusCode: 500 });
    }
    await replaceFieldMappings(q, "externalSync", configId,
      Object.entries(payload.mappings || {}).map(([fieldKey, cfg]) => ({
        fieldKey,
        label: String(cfg.targetColumn).trim(),
        format: cfg.format != null ? String(cfg.format).trim() : null,
      })),
    );
    return { id: configId };
  });
}

async function loadConfigWithMappings(eventType, query) {
  const { rows: cfgRows } = await query(
    `SELECT *, cursor_ts::text AS cursor_ts_text
     FROM active_external_sync_configs WHERE event_type = $1 LIMIT 1`,
    [eventType],
  );
  const cfg = cfgRows?.[0] ?? null;
  if (!cfg) return null;
  const { rows: mapRows } = await query(
    "SELECT field_key, target_column, format FROM external_sync_field_mappings WHERE config_id = $1 ORDER BY sort_order ASC, id ASC",
    [cfg.id],
  );
  const mappings = (mapRows || []).map((r) => ({
    fieldKey: r.field_key,
    targetColumn: r.target_column,
    format: r.format ?? "",
  }));
  return { cfg, mappings, adapter: getAdapter(eventType) };
}

function runExternalSyncOnce(eventType = "access_control") {
  const type = requireEventType(eventType);
  return withDeliveryLock(type, (query) => runDelivery(type, query), () => ({
    skipped: true, eventType: type,
  }));
}

const reportedPendingRuns = new Map();

async function runDelivery(eventType, query) {
  const pending = await getPendingDelivery(eventType, query);
  if (pending) {
    if (reportedPendingRuns.get(eventType) !== pending.id) {
      syncLogger.warn("外庫對接批次待確認，已暫停對接", { eventType, runId: pending.id });
      reportedPendingRuns.set(eventType, pending.id);
    }
    return { blocked: true, eventType, runId: pending.id };
  }
  reportedPendingRuns.delete(eventType);
  const loaded = await loadConfigWithMappings(eventType, query);
  if (!loaded) return { skipped: true, eventType };
  const { cfg, mappings, adapter } = loaded;

  const { rows: [{ id: logId }] } = await query(
    "INSERT INTO external_sync_run_logs (config_id, success, row_count) VALUES ($1, FALSE, 0) RETURNING id",
    [cfg.id],
  );

  let conn = null;
  try {
    const options = parseOptionsJson(cfg.options_json);
    const {
      events: rawEvents,
      cursorEvent: adapterCursorEvent,
    } = await adapter.fetchForSync({
      cursorTsText: cfg.cursor_ts_text,
      cursorEventId: cfg.cursor_event_id,
      cursorSourceKind: cfg.cursor_source_kind,
      limit: 5000,
      options,
    });
    const events =
      adapter.eventType === "access_control"
        ? rawEvents.filter((e) => e.employeeId)
        : rawEvents;

    const columns = mappings.map((m) => m.targetColumn);
    const dataRows = events.map((evt) =>
      mappings.map((m) => adapter.mapValue(evt, m.fieldKey, m)),
    );

    // 考勤彙整可能保留末日，下次從 adapter 指定的位置續讀。
    const cursorSource = adapterCursorEvent ?? rawEvents.at(-1);
    let cursor = null;
    if (cursorSource?.timestamp != null && cursorSource?.id != null) {
      const cursorId = String(cursorSource.id);
      cursor = {
        timestamp: cursorSource.timestamp,
        id: /^[1-9]\d*$/.test(cursorId) ? cursorId : null,
        sourceKind: cursorSource.sourceKind ?? null,
      };
    }
    if (dataRows.length === 0) {
      // 無紀錄：不連外庫、不寫入目標表；若有讀到來源列仍推進游標。
      await completeDelivery(query, logId, 0, cursor);
      return { ok: true, skippedEmpty: true, eventType, rowCount: 0 };
    }
    if (!cursor) throw new Error("外庫對接批次缺少游標");
    const target = {
      dbType: cfg.db_type,
      host: cfg.host,
      port: cfg.port,
      database: cfg.database_name,
    };
    conn = await connectExternalDb({
      ...target, username: cfg.username, password: decryptSecret(cfg.password_enc),
    });
    await query(
      "UPDATE external_sync_run_logs SET pending_delivery = $2::jsonb, row_count = $3 WHERE id = $1",
      [logId, {
        target: { ...target, table: cfg.target_table },
        fromCursor: {
          timestamp: cfg.cursor_ts_text, id: cfg.cursor_event_id, sourceKind: cfg.cursor_source_kind,
        },
        cursor,
      }, dataRows.length],
    );
    await insertRows(conn, cfg.target_table, columns, dataRows);
    await completeDelivery(query, logId, dataRows.length, cursor);
    return { ok: true, eventType, rowCount: dataRows.length };
  } catch (err) {
    try {
      await query(
        `UPDATE external_sync_run_logs SET finished_at = CURRENT_TIMESTAMP, error_message = $2
         WHERE id = $1 AND success = FALSE`,
        [logId, err?.message || String(err)],
      );
    } catch (logError) {
      syncLogger.error("外庫對接失敗紀錄寫入失敗", { eventType, runId: logId, error: logError.message });
    }
    throw err;
  } finally {
    await closeExternalDb(conn);
  }
}

async function deleteConfig(eventType) {
  const type = requireEventType(eventType);
  await withConfigChange(type, (query) => query(
    "UPDATE external_sync_configs SET archived_at = CURRENT_TIMESTAMP WHERE event_type = ? AND archived_at IS NULL",
    [type],
  ));
}

async function resolvePendingDelivery(eventType, runId, outcome) {
  const type = requireEventType(eventType);
  if (!/^[1-9]\d*$/.test(runId) || !["delivered", "retry"].includes(outcome)) {
    throw new Error("請提供有效的批次 ID 與結果（delivered 或 retry）");
  }
  return withDeliveryLock(type, async (query) => {
    const pending = await getPendingDelivery(type, query);
    if (pending?.id !== runId) throw new Error("批次 ID 與目前待確認的批次不符");
    if (outcome === "delivered") {
      await completeDelivery(query, runId, pending.row_count, pending.pending_delivery.cursor);
    } else {
      await query(
        `UPDATE external_sync_run_logs
         SET pending_delivery = NULL, finished_at = CURRENT_TIMESTAMP,
             error_message = CONCAT_WS(' | ', error_message, 'Operator confirmed retry')
         WHERE id = $1`,
        [runId],
      );
    }
  }, () => { throw new Error("此外庫對接作業執行中，請稍後再試"); });
}

module.exports = {
  getConfig,
  listConfigs,
  upsertConfig,
  deleteConfig,
  runExternalSyncOnce,
  getPendingDelivery: (eventType) => getPendingDelivery(requireEventType(eventType)),
  resolvePendingDelivery,
  testExternalDbConnection,
  listEventTypes,
};
