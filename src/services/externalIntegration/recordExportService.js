const fs = require("fs");
const path = require("path");
const { DateTime } = require("luxon");
const SftpClient = require("ssh2-sftp-client");
const db = require("../../database/db");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const { encryptSecret, decryptSecret } = require("../../utils/secretCrypto");
const { getAdapter, requireEventType } = require("./eventTypeRegistry");
const replaceFieldMappings = require("./replaceFieldMappings");
const licenseService = require("../license/licenseService");
const { isExportEventTypeLicensed } = require("../license/backgroundScheduleMatrix");
const {
  normalizeScheduleFreq,
  normalizeScheduleDay,
  resolveExportWindow,
  clampExportIntervalSeconds,
  MIN_EXPORT_INTERVAL_SECONDS,
  MAX_EXPORT_INTERVAL_SECONDS,
} = require("./exportSchedule");

const CSV_BOM = "\uFEFF";
const RECORD_EXPORT_LOCK = 73214;
const INTERVAL_PROGRESS = `CASE WHEN r.schedule_freq = 'interval' THEN GREATEST(
  r.interval_started_at,
  (SELECT max(window_end) FROM record_export_run_logs
   WHERE rule_id = r.id AND run_kind = 'interval' AND success)
) END AS interval_exported_through`;

function requireNonEmpty(value, name) {
  const v = String(value ?? "").trim();
  if (!v) {
    throwApiError(C.VALIDATION_CUSTOM, `${name} 為必填`, { statusCode: 400 });
  }
  return v;
}

function requireTimeHHmm(value, name) {
  const v = String(value ?? "").trim();
  if (!/^\d{2}:\d{2}$/.test(v)) {
    throwApiError(C.VALIDATION_CUSTOM, `${name} 格式必須為 HH:mm`, {
      statusCode: 400,
    });
  }
  return v;
}

function normalizeOutputFormat(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase() === "txt"
    ? "txt"
    : "csv";
}

function normalizeStorageType(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase() === "sftp"
    ? "sftp"
    : "local";
}

function defaultDelimiterForFormat(outputFormat) {
  return normalizeOutputFormat(outputFormat) === "txt" ? "\t" : ",";
}

function normalizeColumnDelimiter(raw, outputFormat) {
  if (raw == null || String(raw).trim() === "") {
    return defaultDelimiterForFormat(outputFormat);
  }
  let s = String(raw);
  if (s.trim() === "\\t") s = "\t";
  if (s.length < 1 || s.length > 4) {
    throwApiError(C.VALIDATION_CUSTOM, "欄位分隔符長度須為 1–4 個字元", {
      statusCode: 400,
    });
  }
  if (/[\r\n]/.test(s)) {
    throwApiError(C.VALIDATION_CUSTOM, "欄位分隔符不可包含換行", {
      statusCode: 400,
    });
  }
  return s;
}

function normalizeIncludeHeader(raw) {
  return raw !== false;
}

function buildExportContent(events, fields, adapter, rule) {
  const delimiter = normalizeColumnDelimiter(
    rule.column_delimiter,
    rule.output_format,
  );
  const delimiterChars = [...delimiter];
  const escapeCell = (value) => {
    const cell = String(value ?? "");
    return /["\r\n]/.test(cell) ||
      delimiterChars.some((char) => cell.includes(char))
      ? `"${cell.replaceAll('"', '""')}"`
      : cell;
  };
  const headers = fields.map((field) =>
    escapeCell(
      field.headerLabel ||
        adapter.getFieldByKey(field.fieldKey)?.label ||
        field.fieldKey,
    ),
  );
  const includeHeader = normalizeIncludeHeader(rule.include_header);
  let content =
    normalizeOutputFormat(rule.output_format) === "csv" && delimiter === ","
      ? CSV_BOM
      : "";
  if (includeHeader) {
    content += headers.join(delimiter) + "\n";
  }
  for (const event of events) {
    content +=
      fields
        .map((field) =>
          escapeCell(adapter.mapValue(event, field.fieldKey, field)),
        )
        .join(delimiter) + "\n";
  }
  return content;
}

function parseFilterJson(raw) {
  if (raw == null) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

async function listRules(eventType) {
  const params = [];
  let sql = "SELECT * FROM active_record_export_rules";
  if (eventType) {
    const type = requireEventType(eventType);
    sql += " WHERE event_type = ?";
    params.push(type);
  }
  sql += " ORDER BY id DESC";
  const rules = (await db.query(sql, params)).map((rule) => ({ ...rule, filter: parseFilterJson(rule.filter_json) }));
  if (!rules?.length) return [];

  const ruleIds = rules.map((r) => r.id);
  const placeholders = ruleIds.map(() => "?").join(", ");
  const legacyRuleIds = rules.filter((rule) => usesLegacyGroups(rule, rule.filter)).map((rule) => rule.id);

  const [groupRows, fieldRows] = await Promise.all([
    legacyRuleIds.length ? db.query(
      "SELECT rule_id, group_id FROM record_export_rule_groups WHERE rule_id = ANY(?::int[]) ORDER BY rule_id, group_id",
      [legacyRuleIds],
    ) : [],
    db.query(
      `SELECT rule_id, field_key, header_label, format, sort_order FROM record_export_field_mappings WHERE rule_id IN (${placeholders}) ORDER BY rule_id ASC, sort_order ASC, id ASC`,
      ruleIds,
    ),
  ]);

  const groupIdsByRule = new Map();
  for (const row of groupRows || []) {
    if (!groupIdsByRule.has(row.rule_id)) groupIdsByRule.set(row.rule_id, []);
    groupIdsByRule.get(row.rule_id).push(row.group_id);
  }

  const fieldsByRule = new Map();
  for (const row of fieldRows || []) {
    if (!fieldsByRule.has(row.rule_id)) fieldsByRule.set(row.rule_id, []);
    fieldsByRule.get(row.rule_id).push({
      fieldKey: row.field_key,
      headerLabel: row.header_label ?? "",
      format: row.format ?? "",
    });
  }

  return rules.map((r) => {
    const filter = r.filter;
    if (usesLegacyGroups(r, filter)) filter.groupIds = groupIdsByRule.get(r.id) ?? [];
    return {
      id: r.id,
      eventType: r.event_type,
      name: r.name,
      filenamePrefix: r.filename_prefix,
      dateFormat: r.date_format,
      timeFormat: r.time_format,
      outputFormat: r.output_format,
      columnDelimiter:
        r.column_delimiter && String(r.column_delimiter).length > 0
          ? r.column_delimiter
          : defaultDelimiterForFormat(r.output_format),
      includeHeader: normalizeIncludeHeader(r.include_header),
      exportTime: String(r.export_time).slice(0, 5),
      scheduleFreq: normalizeScheduleFreq(r.schedule_freq) || "daily",
      scheduleDay: r.schedule_day != null ? Number(r.schedule_day) : null,
      exportIntervalSeconds:
        normalizeScheduleFreq(r.schedule_freq) === "interval"
          ? clampExportIntervalSeconds(r.export_interval_seconds)
          : null,
      storageType: r.storage_type,
      localDir: r.local_dir ?? "",
      sftp:
        r.storage_type === "sftp"
          ? {
              host: r.sftp_host ?? "",
              port: r.sftp_port ?? 22,
              username: r.sftp_username ?? "",
              remoteDir: r.sftp_remote_dir ?? "",
            }
          : null,
      filter,
      groupIds: filter.groupIds ?? [],
      fields: fieldsByRule.get(r.id) ?? [],
    };
  });
}

function usesLegacyGroups(rule, filter) {
  return rule.event_type === "access_control" && !Array.isArray(filter.groupIds);
}

function validateRulePayload(payload, options = {}) {
  const ruleId = options.ruleId ? Number(options.ruleId) : null;
  const isUpdate = Number.isFinite(ruleId) && ruleId > 0;
  const eventType = requireEventType(payload.eventType || "access_control");
  const adapter = getAdapter(eventType);

  const name = requireNonEmpty(payload.name, "規則名稱");
  const filenamePrefix = requireNonEmpty(
    payload.filenamePrefix,
    "檔案名稱前綴",
  );
  const dateFormat = requireNonEmpty(payload.dateFormat, "檔名日期格式");
  const timeFormat = requireNonEmpty(payload.timeFormat, "檔名時間格式");
  const scheduleFreq = normalizeScheduleFreq(payload.scheduleFreq ?? "daily");
  if (!scheduleFreq) {
    throwApiError(
      C.VALIDATION_CUSTOM,
      "排程頻率必須為 daily／weekly／monthly／interval",
      {
        statusCode: 400,
      },
    );
  }
  const exportTime =
    scheduleFreq === "interval"
      ? requireTimeHHmm(payload.exportTime || "00:00", "匯出時間")
      : requireTimeHHmm(payload.exportTime, "匯出時間");
  const scheduleDay = normalizeScheduleDay(scheduleFreq, payload.scheduleDay);
  if (scheduleFreq === "weekly" && scheduleDay == null) {
    throwApiError(C.VALIDATION_CUSTOM, "每週排程須指定星期（1=一…7=日）", {
      statusCode: 400,
    });
  }
  if (scheduleFreq === "monthly" && scheduleDay == null) {
    throwApiError(C.VALIDATION_CUSTOM, "每月排程須指定日期（1–31）", {
      statusCode: 400,
    });
  }
  let exportIntervalSeconds = null;
  if (scheduleFreq === "interval") {
    const n = Number(payload.exportIntervalSeconds);
    if (!Number.isFinite(n)) {
      throwApiError(C.VALIDATION_CUSTOM, "間隔轉存須指定間隔秒數", {
        statusCode: 400,
      });
    }
    const sec = Math.trunc(n);
    if (
      sec < MIN_EXPORT_INTERVAL_SECONDS ||
      sec > MAX_EXPORT_INTERVAL_SECONDS
    ) {
      throwApiError(
        C.VALIDATION_CUSTOM,
        `間隔須為 ${MIN_EXPORT_INTERVAL_SECONDS}–${MAX_EXPORT_INTERVAL_SECONDS} 秒（1 分鐘～24 小時）`,
        { statusCode: 400 },
      );
    }
    exportIntervalSeconds = sec;
  }
  const outputFormat = normalizeOutputFormat(payload.outputFormat);
  const columnDelimiter = normalizeColumnDelimiter(
    payload.columnDelimiter,
    outputFormat,
  );
  const includeHeader = normalizeIncludeHeader(payload.includeHeader);
  const storageType = normalizeStorageType(payload.storageType);

  const rawFilter =
    payload.filter && typeof payload.filter === "object"
      ? payload.filter
      : payload.groupIds
        ? { groupIds: payload.groupIds }
        : {};
  const filter = adapter.validateFilter(rawFilter);

  const fields = Array.isArray(payload.fields) ? payload.fields : [];
  if (fields.length === 0) {
    throwApiError(C.VALIDATION_CUSTOM, "內容至少需選擇一個欄位", {
      statusCode: 400,
    });
  }
  for (const f of fields) {
    const fieldKey = String(f?.fieldKey ?? "").trim();
    const catalog = adapter.getFieldByKey(fieldKey);
    if (!catalog) {
      throwApiError(C.VALIDATION_CUSTOM, `不支援的欄位: ${fieldKey}`, {
        statusCode: 400,
      });
    }
    requireNonEmpty(f?.headerLabel, `欄位「${catalog.label}」輸出表頭`);
    if (catalog.requiresFormat) {
      requireNonEmpty(f?.format, `欄位「${catalog.label}」格式`);
    }
  }

  const localDir =
    storageType === "local"
      ? requireNonEmpty(payload.localDir, "儲存路徑")
      : "";
  const sftpPasswordRaw =
    storageType === "sftp" ? String(payload?.sftp?.password ?? "").trim() : "";
  const sftp =
    storageType === "sftp"
      ? {
          host: requireNonEmpty(payload?.sftp?.host, "SFTP 主機"),
          port: Number(payload?.sftp?.port ?? 22),
          username: requireNonEmpty(payload?.sftp?.username, "SFTP 使用者名稱"),
          password: sftpPasswordRaw,
          remoteDir: requireNonEmpty(payload?.sftp?.remoteDir, "SFTP 儲存路徑"),
        }
      : null;
  if (sftp && !isUpdate && !sftp.password) {
    throwApiError(C.VALIDATION_CUSTOM, "SFTP 密碼為必填", { statusCode: 400 });
  }
  if (
    sftp &&
    (!Number.isFinite(sftp.port) || sftp.port < 1 || sftp.port > 65535)
  ) {
    throwApiError(C.VALIDATION_CUSTOM, "SFTP Port 必須為 1–65535", {
      statusCode: 400,
    });
  }

  return {
    eventType,
    name,
    enabled: payload.enabled !== false,
    filenamePrefix,
    dateFormat,
    timeFormat,
    outputFormat,
    columnDelimiter,
    includeHeader,
    exportTime,
    scheduleFreq,
    scheduleDay,
    exportIntervalSeconds,
    storageType,
    localDir,
    sftp,
    filter,
    fields,
  };
}

async function upsertRule(ruleId, payload) {
  let id = ruleId ? Number(ruleId) : null;
  if (id && !Number.isFinite(id)) id = null;

  const normalized = validateRulePayload(payload, { ruleId: id });

  return db.transaction(async (q) => {
    let current;
    if (id) {
      await lockRuleForEdit(q, id);
      [current] = await q("SELECT * FROM record_export_rules WHERE id = ? AND archived_at IS NULL", [id]);
      if (!current) throwApiError(C.NOT_FOUND, "找不到可編輯的轉存規則");
      await checkPendingRuleEdit(q, current, normalized);
    }
    const sftpPasswordEnc = normalized.sftp?.password
      ? encryptSecret(normalized.sftp.password)
      : current?.sftp_password_enc ?? null;
    const params = [
      normalized.eventType,
      normalized.name,
      normalized.enabled,
      normalized.filenamePrefix,
      normalized.dateFormat,
      normalized.timeFormat,
      normalized.outputFormat,
      normalized.columnDelimiter,
      normalized.includeHeader,
      normalized.exportTime,
      normalized.scheduleFreq,
      normalized.scheduleDay,
      normalized.exportIntervalSeconds,
      normalized.storageType,
      normalized.storageType === "local" ? normalized.localDir : null,
      normalized.storageType === "sftp" ? normalized.sftp.host : null,
      normalized.storageType === "sftp"
        ? Math.trunc(normalized.sftp.port)
        : null,
      normalized.storageType === "sftp" ? normalized.sftp.username : null,
      normalized.storageType === "sftp" ? sftpPasswordEnc : null,
      normalized.storageType === "sftp" ? normalized.sftp.remoteDir : null,
      JSON.stringify(normalized.filter || {}),
    ];

    if (!id) {
      const rows = await q(
        `
          INSERT INTO record_export_rules
            (event_type, name, enabled, filename_prefix, date_format, time_format, output_format, column_delimiter, include_header, export_time, schedule_freq, schedule_day, export_interval_seconds, storage_type, local_dir, sftp_host, sftp_port, sftp_username, sftp_password_enc, sftp_remote_dir, filter_json, interval_started_at)
          VALUES
            (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::time, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, CASE WHEN ? = 'interval' THEN clock_timestamp() END)
          RETURNING id
        `,
        [...params, normalized.scheduleFreq],
      );
      id = rows?.[0]?.id ?? null;
    } else {
      params.push(normalized.scheduleFreq, id);
      const updated = await q(
        `
          UPDATE record_export_rules
          SET event_type = ?, name = ?, enabled = ?, filename_prefix = ?, date_format = ?, time_format = ?, output_format = ?, column_delimiter = ?, include_header = ?, export_time = ?::time,
              schedule_freq = ?, schedule_day = ?, export_interval_seconds = ?,
              storage_type = ?, local_dir = ?, sftp_host = ?, sftp_port = ?, sftp_username = ?, sftp_password_enc = ?, sftp_remote_dir = ?,
              filter_json = ?::jsonb, updated_at = CURRENT_TIMESTAMP,
              interval_started_at = CASE
                WHEN ? <> 'interval' THEN NULL
                WHEN schedule_freq <> 'interval' THEN clock_timestamp()
                ELSE interval_started_at
              END
          WHERE id = ? AND archived_at IS NULL
          RETURNING id
        `,
        params,
      );
      if (!updated.length) throwApiError(C.NOT_FOUND, "找不到可編輯的轉存規則");
    }

    if (!id) {
      throwApiError(C.INTERNAL_ERROR, "儲存規則失敗", { statusCode: 500 });
    }

    await replaceFieldMappings(
      q,
      "recordExport",
      id,
      normalized.fields.map((field) => ({
        fieldKey: String(field.fieldKey).trim(),
        label:
          field.headerLabel != null ? String(field.headerLabel).trim() : null,
        format: field.format != null ? String(field.format).trim() : null,
      })),
    );

    return { id };
  });
}

async function deleteRule(ruleId) {
  const id = Number(ruleId);
  if (!Number.isFinite(id) || id <= 0) return;
  await db.transaction(async (q) => {
    await lockRuleForEdit(q, id);
    await q(
      "UPDATE record_export_rules SET archived_at = CURRENT_TIMESTAMP, enabled = FALSE WHERE id = ? AND archived_at IS NULL",
      [id],
    );
  });
}

async function lockRuleForEdit(query, ruleId) {
  const [{ locked }] = await query("SELECT pg_try_advisory_xact_lock(?, ?) AS locked", [RECORD_EXPORT_LOCK, ruleId]);
  if (!locked) throwApiError(C.CONFLICT, "此規則正在執行，請稍後重試", { statusCode: 409 });
}

function buildExportFilename(rule, now) {
  const dt = DateTime.fromJSDate(now).setZone("Asia/Taipei");
  const invalidTokenChars = rule.storage_type === "local" && process.platform === "win32"
    ? /[<>:"/\\|?*]/g
    : /[/\\]/g;
  const dateToken = dt.toFormat(rule.date_format).replace(invalidTokenChars, "-");
  const timeToken = dt.toFormat(rule.time_format).replace(invalidTokenChars, "-");
  const ext = rule.output_format === "txt" ? "txt" : "csv";
  return `${rule.filename_prefix}_${dateToken}_${timeToken}.${ext}`;
}

function destinationKey(rule) {
  return JSON.stringify(rule.storage_type === "sftp"
    ? ["sftp", rule.sftp_host, rule.sftp_port || 22, rule.sftp_username, rule.sftp_remote_dir || "/"]
    : ["local", rule.local_dir]);
}

async function checkPendingRuleEdit(query, current, next) {
  const pending = await query(
    `SELECT run_kind, staged_at FROM record_export_run_logs
     WHERE rule_id = ? AND run_kind IS NOT NULL AND success = FALSE`,
    [current.id],
  );
  const destination = {
    storage_type: next.storageType,
    local_dir: next.localDir,
    sftp_host: next.sftp?.host,
    sftp_port: Math.trunc(next.sftp?.port) || 22,
    sftp_username: next.sftp?.username,
    sftp_remote_dir: next.sftp?.remoteDir,
  };
  if (destinationKey(current) !== destinationKey(destination)) {
    if (pending.some((run) => run.staged_at)) {
      throwApiError(C.CONFLICT, "有轉存檔案待發布，請先完成該批次再變更儲存位置", { statusCode: 409 });
    }
    await query(
      "UPDATE record_export_run_logs SET output_path = NULL WHERE rule_id = ? AND success = FALSE",
      [current.id],
    );
  }
  if (next.scheduleFreq !== "interval" && pending.some((run) => run.run_kind === "interval")) {
    throwApiError(C.CONFLICT, "有間隔轉存批次待重試，請先完成該批次再切換排程類型", { statusCode: 409 });
  }
}

async function withExportStorage(rule, callback) {
  if (rule.storage_type !== "sftp") {
    const dir = path.resolve(rule.local_dir);
    await fs.promises.mkdir(dir, { recursive: true });
    return callback({
      join: (name) => path.join(dir, name),
      exists: async (file) => {
        try {
          await fs.promises.stat(file);
          return true;
        } catch (error) {
          if (error.code === "ENOENT") return false;
          throw error;
        }
      },
      write: (file, content) => fs.promises.writeFile(file, content, "utf8"),
      publish: (staging, output) => fs.promises.rename(staging, output),
    });
  }

  const client = new SftpClient();
  try {
    await client.connect({
      host: rule.sftp_host,
      port: rule.sftp_port || 22,
      username: rule.sftp_username,
      password: rule.sftp_password_enc ? decryptSecret(rule.sftp_password_enc) : "",
      readyTimeout: 10000,
    });
    const dir = rule.sftp_remote_dir || "/";
    await client.mkdir(dir, true).catch(() => {});
    return await callback({
      join: (name) => path.posix.join(dir, name),
      exists: (file) => client.exists(file),
      write: (file, content) => client.put(Buffer.from(content, "utf8"), file),
      publish: (staging, output) => client.rename(staging, output),
    });
  } finally {
    await client.end().catch(() => {});
  }
}

async function reserveOutputPath(query, storage, rule, run) {
  const filename = buildExportFilename(rule, run.started_at);
  if (/[\\/]/.test(filename)) {
    throw new Error("轉存檔名不可包含目錄分隔符");
  }
  const { name, ext } = path.parse(filename);
  for (let sequence = 0; ; sequence += 1) {
    const output = storage.join(sequence === 0 ? filename : name + "_" + sequence + ext);
    if (await storage.exists(output)) continue;
    try {
      await query("UPDATE record_export_run_logs SET output_path = ? WHERE id = ?", [output, run.id]);
      return output;
    } catch (error) {
      if (error.code !== "23505" || error.constraint !== "idx_record_export_run_logs_output_path") throw error;
    }
  }
}

async function publishExport(query, rule, run, content, rowCount) {
  return withExportStorage(rule, async (storage) => {
    const output = run.output_path || await reserveOutputPath(query, storage, rule, run);
    const staging = output + ".ba-" + run.id + ".part";

    if (!run.staged_at) {
      await storage.write(staging, content);
      await query(
        "UPDATE record_export_run_logs SET staged_at = clock_timestamp(), row_count = ? WHERE id = ?",
        [rowCount, run.id],
      );
    }

    const hasStaging = await storage.exists(staging);
    const hasOutput = await storage.exists(output);
    if (hasStaging && !hasOutput) {
      await storage.publish(staging, output);
    } else if (hasStaging || !hasOutput) {
      throw new Error("無法確認轉存檔案發布狀態，請核對暫存檔與輸出檔");
    }
    return output;
  });
}

async function readExportEvents(query, rule, run, adapter) {
  let filter = parseFilterJson(rule.filter_json);
  if (usesLegacyGroups(rule, filter)) {
    const groups = await query("SELECT group_id FROM record_export_rule_groups WHERE rule_id = ?", [rule.id]);
    filter = { ...filter, groupIds: groups.map((row) => row.group_id) };
  }
  const fields = await query(
    `SELECT field_key AS "fieldKey", trim(header_label) AS "headerLabel", format
     FROM record_export_field_mappings WHERE rule_id = ? ORDER BY sort_order, id`,
    [rule.id],
  );
  if (!fields.length) {
    throwApiError(C.VALIDATION_CUSTOM, "規則未設定任何輸出欄位", { statusCode: 400 });
  }

  await query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  let events;
  try {
    if (rule.event_type === "access_control" && filter.groupIds?.length) {
      const groups = await query("SELECT id FROM person_groups WHERE id = ANY(?::int[])", [filter.groupIds]);
      const existingIds = new Set(groups.map(({ id }) => Number(id)));
      const missingIds = [...new Set(filter.groupIds.map(Number))].filter((id) => !existingIds.has(id));
      if (missingIds.length) {
        throwApiError(C.RECORD_EXPORT_VALIDATION_FAILED, `轉存規則的人員群組已不存在（ID ${missingIds.join("、")}），請編輯規則重新選擇群組`, {
          statusCode: 400,
        });
      }
    }
    events = await adapter.fetchForExport({
      filter,
      startTime: run.window_start,
      endTime: run.window_end,
      limit: null,
      query,
    });
    await query("COMMIT");
  } catch (error) {
    await query("ROLLBACK");
    throw error;
  }

  return {
    rowCount: events.length,
    content: events.length ? buildExportContent(events, fields, adapter, rule) : "",
  };
}

async function selectExportRun(query, rule, window, now) {
  const kind = window ? "backfill" : rule.schedule_freq === "interval" ? "interval" : "fixed";
  const { start, end } = window || resolveExportWindow({
    scheduleFreq: rule.schedule_freq,
    scheduleDay: rule.schedule_day,
    exportIntervalSeconds: rule.export_interval_seconds,
    now,
  });
  const [previous] = kind === "interval"
    ? await query(
        `SELECT * FROM record_export_run_logs
         WHERE rule_id = ? AND run_kind = 'interval' AND success = FALSE ORDER BY id LIMIT 1`,
        [rule.id],
      )
    : await query(
        `SELECT * FROM record_export_run_logs
         WHERE rule_id = ? AND run_kind = ? AND window_start = ? AND window_end = ?
           AND (run_kind <> 'backfill' OR NOT success OR row_count > 0)
         ORDER BY id DESC LIMIT 1`,
        [rule.id, kind, start, end],
      );
  if (previous) return previous;

  const windowStart = kind === "interval" ? rule.interval_exported_through || start : start;
  if (windowStart >= end) return null;
  const [run] = await query(
    `INSERT INTO record_export_run_logs (rule_id, run_kind, window_start, window_end)
     VALUES (?, ?, ?, ?) RETURNING *`,
    [rule.id, kind, windowStart, end],
  );
  return run;
}

async function completeExportRun(query, run, rowCount, filePath) {
  await query(
    `UPDATE record_export_run_logs
     SET finished_at = clock_timestamp(), success = TRUE, row_count = ?, file_paths = ?::TEXT[], error_message = NULL
     WHERE id = ?`,
    [rowCount, filePath ? [filePath] : [], run.id],
  );
}

function exportResult(run, rowCount, filePath, alreadyCompleted = false) {
  return { ok: true, skippedEmpty: rowCount === 0, rowCount, filePath, alreadyCompleted, runId: run.id };
}

async function runRecordExportRule(ruleId, { window, retryId } = {}) {
  const manual = Boolean(window || retryId);
  const features = manual ? await licenseService.getEffectiveLicensedFeatures() : null;
  const client = await db.pool.connect();
  const query = async (sql, params = []) => {
    const converted = db.convertQueryParams(sql, params);
    return (await client.query(converted.sql, converted.params)).rows;
  };
  let locked = false;
  let discardConnection = false;
  try {
    [{ locked }] = await query("SELECT pg_try_advisory_lock(?, ?) AS locked", [RECORD_EXPORT_LOCK, ruleId]);
    if (!locked) {
      if (manual) throwApiError(C.CONFLICT, "此規則正在執行，請稍後重試", { statusCode: 409 });
      return { skipped: true };
    }
    const [rule] = await query(
      `SELECT r.*, ${INTERVAL_PROGRESS} FROM record_export_rules r WHERE r.id = ? AND r.archived_at IS NULL`,
      [ruleId],
    );
    if (!manual && !rule?.enabled) return { skipped: true };
    if (!rule) throwApiError(C.NOT_FOUND, "找不到轉存規則", { statusCode: 404 });
    if (manual && !isExportEventTypeLicensed(features, rule.event_type)) {
      throwApiError(C.FORBIDDEN, "此轉存事件類型尚未取得授權", { statusCode: 403 });
    }

    const [retriedRun] = retryId ? await query(
      "SELECT * FROM record_export_run_logs WHERE rule_id = ? AND id = ? AND run_kind IS NOT NULL",
      [rule.id, retryId],
    ) : [];
    if (retryId && !retriedRun) throwApiError(C.NOT_FOUND, "找不到可重試的轉存批次", { statusCode: 404 });
    const run = retriedRun || await selectExportRun(query, rule, window, new Date());
    if (!run) return { skipped: true };
    if (run.success) return exportResult(run, run.row_count, run.file_paths[0] || "", true);

    try {
      if (run.finished_at) {
        await query("UPDATE record_export_run_logs SET finished_at = NULL, error_message = NULL WHERE id = ?", [run.id]);
      }
      const { rowCount, content } = run.staged_at
        ? { rowCount: run.row_count }
        : await readExportEvents(query, rule, run, getAdapter(rule.event_type));
      const filePath = rowCount ? await publishExport(query, rule, run, content, rowCount) : "";
      await completeExportRun(query, run, rowCount, filePath);
      return exportResult(run, rowCount, filePath);
    } catch (error) {
      await query(
        "UPDATE record_export_run_logs SET finished_at = clock_timestamp(), error_message = ? WHERE id = ? AND success = FALSE",
        [error.message || String(error), run.id],
      ).catch(() => {});
      throw error;
    }
  } finally {
    if (locked) {
      await query("SELECT pg_advisory_unlock(?, ?)", [RECORD_EXPORT_LOCK, ruleId]).catch(() => {
        discardConnection = true;
      });
    }
    client.release(discardConnection);
  }
}

async function listRuleRuns(ruleId) {
  const [rule] = await db.query(
    `SELECT ${INTERVAL_PROGRESS} FROM record_export_rules r WHERE r.id = ? AND r.archived_at IS NULL`,
    [ruleId],
  );
  if (!rule) throwApiError(C.NOT_FOUND, "找不到轉存規則", { statusCode: 404 });
  const runs = await db.query(
    `SELECT id, run_kind AS "runKind", window_start AS "windowStart", window_end AS "windowEnd",
            started_at AS "startedAt", finished_at AS "finishedAt", success,
            row_count AS "rowCount", file_paths AS "filePaths", output_path AS "outputPath",
            error_message AS "errorMessage"
     FROM record_export_run_logs WHERE rule_id = ? ORDER BY started_at DESC, id DESC LIMIT 20`,
    [ruleId],
  );
  return { exportedThrough: rule.interval_exported_through, runs };
}

function listScheduledRules() {
  return db.query(
    `SELECT r.id, r.event_type, r.export_time, r.schedule_freq, r.schedule_day,
            r.export_interval_seconds, ${INTERVAL_PROGRESS}
     FROM record_export_rules r WHERE r.enabled = TRUE AND r.archived_at IS NULL ORDER BY r.id`,
  );
}

async function backfillRule(ruleId, payload) {
  const parse = (value) => typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? DateTime.fromISO(value, { setZone: true })
    : null;
  const start = parse(payload?.start);
  const end = parse(payload?.end);
  if (!start?.isValid || !end?.isValid || +start >= +end || +end > Date.now()) {
    throwApiError(C.RECORD_EXPORT_VALIDATION_FAILED, "截止時間須晚於開始時間且不可在未來，起訖時間需含時區", { statusCode: 400 });
  }
  return runRecordExportRule(ruleId, { window: { start: start.toJSDate(), end: end.toJSDate() } });
}

module.exports = {
  listRules,
  upsertRule,
  deleteRule,
  runRecordExportRule,
  listRuleRuns,
  listScheduledRules,
  backfillRule,
};
