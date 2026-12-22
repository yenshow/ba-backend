const { Client: PgClient } = require("pg");
const mysql = require("mysql2/promise");
const mssql = require("mssql");
const db = require("../../database/db");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const { encryptSecret, decryptSecret } = require("../../utils/secretCrypto");
const { getAdapter, requireEventType, listEventTypes } = require("./eventTypeRegistry");
const { normalizeOptionsGrain } = require("./eventAdapters");
const { loadAccessDelivery } = require("./externalAccessSync");
const replaceFieldMappings = require("./replaceFieldMappings");
const {
  getPendingDelivery, getDeliveryHistory, withDeliveryLock, withConfigChange, completeDelivery, failDelivery,
} = require("./externalSyncDelivery");
const syncLogger = require("../../utils/logger").createLogger("externalSync");
const EXTERNAL_QUERY_TIMEOUT_MS = 20_000;
const SOURCE_BATCH_LIMIT = 5000;
const MAX_BATCHES_PER_TICK = 20;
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
  if (!mappings || typeof mappings !== "object" || Array.isArray(mappings) || !Object.keys(mappings).length) {
    throwApiError(C.VALIDATION_CUSTOM, "請至少設定一個欄位映射", { statusCode: 400 });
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

function targetParts(value, dbType) {
  const input = String(value ?? "").trim();
  const pattern = /\s*("(?:[^"]|"")+"|`(?:[^`]|``)+`|\[(?:[^\]]|\]\])+\]|[\p{L}_][\p{L}\p{N}_$#]*)\s*(\.|$)/gyu;
  const parts = [];
  let match;
  while ((match = pattern.exec(input))) {
    const name = match[1];
    if (name[0] === '"') parts.push(name.slice(1, -1).replaceAll('""', '"'));
    else if (name[0] === "`") parts.push(name.slice(1, -1).replaceAll("``", "`"));
    else if (name[0] === "[") parts.push(name.slice(1, -1).replaceAll("]]", "]"));
    else parts.push(dbType === "postgres" ? name.replace(/[A-Z]/g, (ch) => ch.toLowerCase()) : name);
    if (!match[2] && pattern.lastIndex === input.length && parts.length <= (dbType === "sqlserver" ? 3 : 2)) {
      return parts;
    }
  }
  throwApiError(C.VALIDATION_CUSTOM, "第三方資料庫表格名稱格式不正確", { statusCode: 400 });
}

function quoteIdentifier(dbType, name) {
  if (dbType === "mysql") return "`" + name.replaceAll("`", "``") + "`";
  if (dbType === "sqlserver") return "[" + name.replaceAll("]", "]]") + "]";
  return '"' + name.replaceAll('"', '""') + '"';
}

function targetIdentifier(dbType, tableName) {
  return targetParts(tableName, dbType).map((part) => quoteIdentifier(dbType, part)).join(".");
}

function buildInsertSql(dbType, tableName, columns, rowCount) {
  const target = targetIdentifier(dbType, tableName);
  const names = columns.map((name) => quoteIdentifier(dbType, name)).join(", ");
  const values = Array.from({ length: rowCount }, (_, row) => {
    const parameters = columns.map((_, column) => {
      const index = row * columns.length + column;
      if (dbType === "postgres") return `$${index + 1}`;
      if (dbType === "sqlserver") return `@p${index + 1}`;
      return "?";
    });
    return `(${parameters.join(", ")})`;
  });
  return `INSERT INTO ${target} (${names}) VALUES ${values.join(", ")}`;
}

async function queryTarget(conn, sql, values = [], transaction) {
  if (conn.type === "postgres") await conn.client.query(sql, values);
  else if (conn.type === "mysql") {
    await conn.client.query({ sql, timeout: EXTERNAL_QUERY_TIMEOUT_MS }, values);
  }
  else {
    const request = transaction ? transaction.request() : conn.client.request();
    values.forEach((value, index) => request.input(`p${index + 1}`, value));
    await request.query(sql);
  }
}

function writeBatchSize(dbType, columnCount) {
  const parameterBudget = dbType === "sqlserver" ? 2000 : 60000;
  return Math.min(dbType === "sqlserver" ? 1000 : SOURCE_BATCH_LIMIT, Math.floor(parameterBudget / columnCount));
}

async function checkMySqlTransactionalTarget(conn, tableName) {
  const parts = targetParts(tableName, "mysql");
  const [rows] = await conn.client.query(
    `SELECT e.TRANSACTIONS AS supported FROM information_schema.TABLES t
     JOIN information_schema.ENGINES e ON e.ENGINE = t.ENGINE
     WHERE t.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND t.TABLE_NAME = ?`,
    [parts.length === 2 ? parts[0] : null, parts.at(-1)],
  );
  if (rows[0]?.supported !== "YES") throw new Error("MySQL 目標表須支援交易才可分批寫入");
}

async function insertRows(conn, tableName, columns, rows) {
  const batchSize = writeBatchSize(conn.type, columns.length);
  if (batchSize < 1) throw new Error("映射欄位數超出資料庫參數上限");
  const sqlServer = conn.type === "sqlserver";
  const transaction = sqlServer && rows.length > batchSize ? new mssql.Transaction(conn.client) : null;
  const insertChunk = (chunk) => queryTarget(conn, buildInsertSql(conn.type, tableName, columns, chunk.length), chunk.flat(), transaction);
  if (rows.length <= batchSize) return insertChunk(rows);
  if (conn.type === "postgres") await conn.client.query("BEGIN");
  else if (sqlServer) await transaction.begin();
  else await conn.client.beginTransaction();
  let committing = false;
  try {
    for (let start = 0; start < rows.length; start += batchSize) {
      await insertChunk(rows.slice(start, start + batchSize));
    }
    committing = true;
    if (conn.type === "postgres") await conn.client.query("COMMIT");
    else if (sqlServer) await transaction.commit();
    else await conn.client.commit();
  } catch (error) {
    try {
      if (conn.type === "postgres") await conn.client.query("ROLLBACK");
      else if (sqlServer) await transaction.rollback();
      else await conn.client.rollback();
      if (!committing) error.deliveryRolledBack = true;
    } catch {
      // Preserve the pending delivery when rollback could not be confirmed.
    }
    throw error;
  }
}

async function preflightTarget(conn, tableName, columns) {
  if (new Set(columns).size !== columns.length) throw new Error("第三方欄位映射重複");
  if (conn.type === "sqlserver") {
    const request = conn.client.request().input("target", targetIdentifier(conn.type, tableName));
    const values = columns.map((column, index) => {
      request.input(`c${index}`, column);
      return `(@c${index})`;
    });
    const { recordset } = await request.query(`SELECT column_name,
      COLUMNPROPERTY(OBJECT_ID(@target), column_name, 'ColumnID') AS column_id,
      HAS_PERMS_BY_NAME(@target, 'OBJECT', 'INSERT') AS can_insert
      FROM (VALUES ${values.join(", ")}) AS mapped(column_name)`);
    if (recordset[0]?.can_insert !== 1) throw new Error("目標表不存在或沒有 INSERT 權限");
    const missing = recordset.filter((row) => row.column_id == null).map((row) => row.column_name);
    if (missing.length) throw new Error(`目標表缺少欄位 ${missing.join("、")}`);
    if (new Set(recordset.map(({ column_id }) => column_id)).size !== columns.length) {
      throw new Error("第三方欄位映射重複");
    }
  } else {
    await queryTarget(conn, `EXPLAIN ${buildInsertSql(conn.type, tableName, columns, 1)}`, columns.map(() => null));
  }
}

async function testExternalDbConnection(opts) {
  const access = { ...opts };
  if (!access.password && access.eventType) {
    const [saved] = await db.query(
      `SELECT password_enc FROM active_external_sync_configs WHERE event_type = ?
       AND db_type = ? AND host = ? AND port = ? AND database_name = ? AND username = ?`,
      [requireEventType(access.eventType), access.dbType, access.host, access.port, access.database, access.username],
    );
    if (saved) access.password = decryptSecret(saved.password_enc);
  }
  if (!access.password) throwApiError(C.VALIDATION_CUSTOM, "請輸入資料庫密碼", { statusCode: 400 });
  const conn = await connectExternalDb(access);
  try {
    if (opts.targetTable && opts.columns?.length) {
      try {
        await preflightTarget(conn, opts.targetTable, opts.columns);
      } catch (error) {
        throwApiError(C.EXTERNAL_SYNC_VALIDATION_FAILED, `目標表檢查失敗。${error.message}`, { statusCode: 400 });
      }
      return { targetChecked: true };
    }
    await queryTarget(conn, "SELECT 1");
    return { targetChecked: false };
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
  targetParts(targetTable, dbType);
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
            access_finalized_day = CASE
              WHEN EXCLUDED.event_type = 'access_control' AND EXCLUDED.options_json->>'grain' = 'daily_first_last'
                AND COALESCE(external_sync_configs.options_json->>'grain', external_sync_configs.options_json->>'punchMode') IS DISTINCT FROM 'daily_first_last'
              THEN GREATEST(external_sync_configs.access_finalized_day,
                (external_sync_configs.cursor_ts AT TIME ZONE 'Asia/Taipei')::date)
              ELSE external_sync_configs.access_finalized_day END,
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
     FROM external_sync_configs WHERE event_type = $1 AND archived_at IS NULL LIMIT 1`,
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
  return withDeliveryLock(type, async (query) => {
    let rowCount = 0;
    for (let batch = 1; ; batch += 1) {
      const result = await runDelivery(type, query);
      if (!result.ok) return result;
      rowCount += result.rowCount;
      if (!result.hasMore || batch === MAX_BATCHES_PER_TICK) {
        return { ...result, rowCount, skippedEmpty: rowCount === 0 };
      }
    }
  }, () => ({
    skipped: true, eventType: type,
  }));
}

const reportedPendingRuns = new Map();

async function readDeliveryBatch(query, cfg, adapter) {
  const options = parseOptionsJson(cfg.options_json);
  if (cfg.event_type === "access_control") {
    return loadAccessDelivery(query, cfg, adapter, {
      daily: normalizeOptionsGrain(adapter, options).grain === "daily_first_last",
      limit: SOURCE_BATCH_LIMIT,
    });
  }
  const { events, cursorEvent } = await adapter.fetchForSync({
    cursorTsText: cfg.cursor_ts_text,
    cursorEventId: cfg.cursor_event_id,
    cursorSourceKind: cfg.cursor_source_kind,
    limit: SOURCE_BATCH_LIMIT,
    options,
  });
  const last = cursorEvent ?? events.at(-1);
  const id = String(last?.id ?? "");
  const cursor = last?.timestamp != null && last?.id != null ? {
    timestamp: last.timestamp,
    id: /^[1-9]\d*$/.test(id) ? id : null,
    sourceKind: last.sourceKind ?? null,
  } : null;
  return { events, cursor, hasMore: events.length === SOURCE_BATCH_LIMIT };
}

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
  let writingTo = null;
  try {
    if (!mappings.length) throw new Error("請至少設定一個欄位映射");
    const { events: rawEvents, cursor, progress, hasMore } = await readDeliveryBatch(query, cfg, adapter);
    const events =
      adapter.eventType === "access_control"
        ? rawEvents.filter((e) => e.employeeId)
        : rawEvents;

    const columns = mappings.map((m) => m.targetColumn);
    const dataRows = events.map((evt) =>
      mappings.map((m) => adapter.mapValue(evt, m.fieldKey, m)),
    );

    if (dataRows.length === 0) {
      // 無紀錄：不連外庫、不寫入目標表；若有讀到來源列仍推進游標。
      await completeDelivery(query, logId, 0, cursor, progress);
      return { ok: true, skippedEmpty: true, eventType, rowCount: 0, hasMore };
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
    if (conn.type === "mysql" && dataRows.length > writeBatchSize(conn.type, columns.length)) {
      await checkMySqlTransactionalTarget(conn, cfg.target_table);
    }
    await query(
      "UPDATE external_sync_run_logs SET pending_delivery = $2::jsonb, row_count = $3 WHERE id = $1",
      [logId, {
        target: { ...target, table: cfg.target_table },
        fromCursor: {
          timestamp: cfg.cursor_ts_text, id: cfg.cursor_event_id, sourceKind: cfg.cursor_source_kind,
        },
        cursor, progress,
      }, dataRows.length],
    );
    writingTo = conn.type;
    await insertRows(conn, cfg.target_table, columns, dataRows);
    writingTo = null;
    await completeDelivery(query, logId, dataRows.length, cursor, progress);
    return { ok: true, eventType, rowCount: dataRows.length, hasMore };
  } catch (err) {
    try {
      await failDelivery(query, logId, err, writingTo);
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
      await completeDelivery(query, runId, pending.row_count, pending.pending_delivery.cursor, pending.pending_delivery.progress);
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
  getDeliveryHistory: (eventType) => getDeliveryHistory(requireEventType(eventType)),
  resolvePendingDelivery,
  testExternalDbConnection,
  listEventTypes,
};
