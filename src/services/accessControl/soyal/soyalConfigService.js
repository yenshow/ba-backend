/**
 * 701 TCP-Link 連線設定：以設備管理（access_control + soyal_701）為主檔。
 * 舊 system_settings SOYAL_LINK_* 僅供一次性遷移後標記廢棄。
 */

const db = require("../../../database/db");
const settingsService = require("../../platform/settingsService");
const {
  SOYAL_LINK_CATEGORY,
  isSoyalLinkDevice,
} = require("../../../constants/soyalLinkDevice");
const { parseConfig } = require("../../../utils/deviceHelpers");
const { materializeDeviceConfig } = require("../../../utils/deviceConfigCrypto");
const logger = require("../../../utils/logger");

const log = logger.createLogger("soyalConfig");

const SETTING_KEYS = {
  ENABLED: "SOYAL_LINK_ENABLED",
  HOST: "SOYAL_LINK_HOST",
  PORT: "SOYAL_LINK_PORT",
  LOGIN_USER: "SOYAL_LINK_LOGIN_USER",
  AREA: "SOYAL_LINK_AREA",
  NODE_START: "SOYAL_LINK_NODE_START",
  NODE_END: "SOYAL_LINK_NODE_END",
  POLL_INTERVAL_MS: "SOYAL_LINK_POLL_INTERVAL_MS",
  TIMEOUT_MS: "SOYAL_LINK_TIMEOUT_MS",
  MIGRATED: "SOYAL_LINK_MIGRATED",
};

const ALL_KEYS = Object.values(SETTING_KEYS);

const DEFAULTS = {
  enabled: false,
  host: "192.168.4.10",
  port: 1631,
  loginUser: "",
  area: 0,
  nodeStart: 1,
  nodeEnd: 1,
  pollIntervalMs: 5000,
  timeoutMs: 5000,
};

const toBool = (v, fallback = false) => {
  if (v == null || v === "") return fallback;
  if (typeof v === "boolean") return v;
  const s = String(v).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
};

const toInt = (v, fallback, { min, max } = {}) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  let x = Math.trunc(n);
  if (min != null) x = Math.max(min, x);
  if (max != null) x = Math.min(max, x);
  return x;
};

const mapFromStore = (map = {}) => {
  const nodeStart = toInt(map[SETTING_KEYS.NODE_START], DEFAULTS.nodeStart, {
    min: 1,
    max: 254,
  });
  let nodeEnd = toInt(map[SETTING_KEYS.NODE_END], nodeStart, {
    min: 1,
    max: 254,
  });
  if (nodeEnd < nodeStart) nodeEnd = nodeStart;

  return {
    enabled: toBool(map[SETTING_KEYS.ENABLED], DEFAULTS.enabled),
    host: String(map[SETTING_KEYS.HOST] ?? DEFAULTS.host).trim() || DEFAULTS.host,
    port: toInt(map[SETTING_KEYS.PORT], DEFAULTS.port, { min: 1, max: 65535 }),
    loginUser: String(map[SETTING_KEYS.LOGIN_USER] ?? "").trim(),
    area: toInt(map[SETTING_KEYS.AREA], DEFAULTS.area, { min: 0, max: 15 }),
    nodeStart,
    nodeEnd,
    pollIntervalMs: toInt(
      map[SETTING_KEYS.POLL_INTERVAL_MS],
      DEFAULTS.pollIntervalMs,
      { min: 1000, max: 60000 },
    ),
    timeoutMs: toInt(map[SETTING_KEYS.TIMEOUT_MS], DEFAULTS.timeoutMs, {
      min: 500,
      max: 30000,
    }),
  };
};

const sanitizeInput = (input = {}) => {
  const nodeStart = toInt(input.nodeStart, DEFAULTS.nodeStart, {
    min: 1,
    max: 254,
  });
  let nodeEnd = toInt(input.nodeEnd, nodeStart, { min: 1, max: 254 });
  if (nodeEnd < nodeStart) nodeEnd = nodeStart;

  const loginUser = String(
    input.loginUser ?? input.username ?? "",
  ).trim();

  return {
    enabled: toBool(input.enabled, true),
    host: String(input.host ?? "").trim(),
    port: toInt(input.port, DEFAULTS.port, { min: 1, max: 65535 }),
    loginUser,
    area: toInt(input.area, DEFAULTS.area, { min: 0, max: 15 }),
    nodeStart,
    nodeEnd,
    pollIntervalMs: toInt(input.pollIntervalMs, DEFAULTS.pollIntervalMs, {
      min: 1000,
      max: 60000,
    }),
    timeoutMs: toInt(input.timeoutMs, DEFAULTS.timeoutMs, {
      min: 500,
      max: 30000,
    }),
  };
};

const configFromDeviceRow = (row) => {
  const raw = parseConfig(row?.config) || {};
  const cfg = materializeDeviceConfig(raw) || raw;
  const loginUser = String(cfg.loginUser || cfg.username || "").trim();
  const nodeStart = toInt(cfg.nodeStart ?? cfg.node_start, DEFAULTS.nodeStart, {
    min: 1,
    max: 254,
  });
  let nodeEnd = toInt(cfg.nodeEnd ?? cfg.node_end, nodeStart, {
    min: 1,
    max: 254,
  });
  if (nodeEnd < nodeStart) nodeEnd = nodeStart;

  return {
    deviceId: Number(row.id),
    deviceName: row.name || `701#${row.id}`,
    enabled: row.enabled !== false,
    host: String(cfg.host || "").trim(),
    port: toInt(cfg.port, DEFAULTS.port, { min: 1, max: 65535 }),
    loginUser,
    area: toInt(cfg.area, DEFAULTS.area, { min: 0, max: 15 }),
    nodeStart,
    nodeEnd,
    pollIntervalMs: toInt(
      cfg.pollIntervalMs ?? cfg.poll_interval_ms,
      DEFAULTS.pollIntervalMs,
      { min: 1000, max: 60000 },
    ),
    timeoutMs: toInt(cfg.timeoutMs ?? cfg.timeout_ms, DEFAULTS.timeoutMs, {
      min: 500,
      max: 30000,
    }),
  };
};

const listSoyalLinkDeviceRows = async () => {
  const rows = await db.query(
    `SELECT d.id, d.name, d.enabled, d.config,
            dm.category_code AS model_category_code
     FROM active_devices d
     LEFT JOIN active_device_models dm ON dm.id = d.model_id
     WHERE d.type_code = 'access_control'
     ORDER BY d.id ASC`,
  );
  return (rows || []).filter((row) =>
    isSoyalLinkDevice({
      config: parseConfig(row.config) || {},
      model_category_code: row.model_category_code,
    }),
  );
};

const listSoyalLinkConfigs = async () => {
  const rows = await listSoyalLinkDeviceRows();
  return rows.map(configFromDeviceRow).filter((c) => c.host && c.loginUser);
};

const listEnabledSoyalLinkConfigs = async () => {
  const all = await listSoyalLinkConfigs();
  return all.filter((c) => c.enabled);
};

const getDeviceConfigById = async (deviceId) => {
  const id = Number(deviceId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const rows = await db.query(
    `SELECT d.id, d.name, d.enabled, d.config,
            dm.category_code AS model_category_code
     FROM active_devices d
     LEFT JOIN active_device_models dm ON dm.id = d.model_id
     WHERE d.id = ? AND d.type_code = 'access_control'
     LIMIT 1`,
    [id],
  );
  const row = rows?.[0];
  if (!row) return null;
  if (
    !isSoyalLinkDevice({
      config: parseConfig(row.config) || {},
      model_category_code: row.model_category_code,
    })
  ) {
    return null;
  }
  return configFromDeviceRow(row);
};

const markLegacyMigrated = async () => {
  await settingsService.upsertSetting(
    SETTING_KEYS.MIGRATED,
    "true",
    "701ServerSQL 已遷移至設備管理（廢棄 SOYAL_LINK_*）",
  );
  await settingsService.upsertSetting(
    SETTING_KEYS.ENABLED,
    "false",
    "701ServerSQL 已遷移至設備管理",
  );
};

/**
 * 若仍有舊 settings 且尚無 701 設備，匯入成一筆設備後標記 settings 廢棄。
 */
const migrateLegacySettingsToDeviceIfNeeded = async () => {
  const map = await settingsService.getSettingsByKeys([
    ...ALL_KEYS.filter((k) => k !== SETTING_KEYS.MIGRATED),
    SETTING_KEYS.MIGRATED,
  ]);
  if (toBool(map[SETTING_KEYS.MIGRATED], false)) {
    return { migrated: false, reason: "already_migrated" };
  }

  const existing = await listSoyalLinkDeviceRows();
  if (existing.length > 0) {
    await markLegacyMigrated();
    return { migrated: false, reason: "device_exists", deviceId: existing[0].id };
  }

  const legacy = mapFromStore(map);
  const hasLegacy =
    Boolean(legacy.host) &&
    Boolean(legacy.loginUser) &&
    (legacy.enabled ||
      Boolean(map[SETTING_KEYS.HOST]) ||
      Boolean(map[SETTING_KEYS.LOGIN_USER]));

  if (!hasLegacy) {
    await markLegacyMigrated();
    return { migrated: false, reason: "no_legacy" };
  }

  const models = await db.query(
    `SELECT id FROM active_device_models
     WHERE type_code = 'access_control' AND category_code = ?
     ORDER BY id ASC LIMIT 1`,
    [SOYAL_LINK_CATEGORY],
  );
  let modelId = models?.[0]?.id;
  if (!modelId) {
    const byName = await db.query(
      `SELECT id FROM active_device_models
       WHERE type_code = 'access_control' AND name = '701ServerSQL'
       ORDER BY id ASC LIMIT 1`,
    );
    modelId = byName?.[0]?.id;
  }
  if (!modelId) {
    log.warn("無法遷移 SOYAL_LINK_*：找不到 701ServerSQL 型號");
    return { migrated: false, reason: "model_missing" };
  }

  const config = {
    type: "access_control",
    is_soyal_link: true,
    host: legacy.host,
    port: legacy.port,
    username: legacy.loginUser,
    loginUser: legacy.loginUser,
    password: "",
    area: legacy.area,
    nodeStart: legacy.nodeStart,
    nodeEnd: legacy.nodeEnd,
    pollIntervalMs: legacy.pollIntervalMs,
    timeoutMs: legacy.timeoutMs,
  };

  const inserted = await db.query(
    `INSERT INTO devices (name, type_code, model_id, description, config, enabled, created_by)
     VALUES (?, 'access_control', ?, ?, ?::jsonb, ?, NULL)
     RETURNING id`,
    [
      "701ServerSQL（遷移）",
      modelId,
      "由環境設定 SOYAL_LINK_* 自動遷移",
      JSON.stringify(config),
      legacy.enabled !== false,
    ],
  );
  const deviceId = inserted?.[0]?.id;
  await markLegacyMigrated();
  log.info("已將 SOYAL_LINK_* 遷移為設備", { deviceId });
  return { migrated: true, deviceId };
};

/** @deprecated 環境設定頁已移除；回傳第一台啟用主機或 defaults（相容舊 status API） */
const getConfig = async () => {
  await migrateLegacySettingsToDeviceIfNeeded();
  const enabled = await listEnabledSoyalLinkConfigs();
  if (enabled.length > 0) {
    const first = enabled[0];
    return {
      enabled: true,
      host: first.host,
      port: first.port,
      loginUser: first.loginUser,
      area: first.area,
      nodeStart: first.nodeStart,
      nodeEnd: first.nodeEnd,
      pollIntervalMs: first.pollIntervalMs,
      timeoutMs: first.timeoutMs,
      deviceId: first.deviceId,
    };
  }
  const all = await listSoyalLinkConfigs();
  if (all.length > 0) {
    const first = all[0];
    return {
      enabled: false,
      host: first.host,
      port: first.port,
      loginUser: first.loginUser,
      area: first.area,
      nodeStart: first.nodeStart,
      nodeEnd: first.nodeEnd,
      pollIntervalMs: first.pollIntervalMs,
      timeoutMs: first.timeoutMs,
      deviceId: first.deviceId,
    };
  }
  return { ...DEFAULTS, enabled: false };
};

/** @deprecated 請改於設備管理編輯 701 主機 */
const saveConfig = async (input) => {
  const next = sanitizeInput(input);
  if (next.enabled) {
    if (!next.host) {
      const err = new Error("啟用時必須填寫 701 TCP-Link 主機");
      err.statusCode = 400;
      throw err;
    }
    if (!next.loginUser) {
      const err = new Error("啟用時必須填寫 701 登入帳號");
      err.statusCode = 400;
      throw err;
    }
  }
  await migrateLegacySettingsToDeviceIfNeeded();
  const rows = await listSoyalLinkDeviceRows();
  if (rows.length === 0) {
    const err = new Error("請先於設備管理新增 701ServerSQL 主機");
    err.statusCode = 400;
    throw err;
  }
  const row = rows[0];
  const prev = parseConfig(row.config) || {};
  const merged = {
    ...prev,
    type: "access_control",
    is_soyal_link: true,
    host: next.host,
    port: next.port,
    username: next.loginUser,
    loginUser: next.loginUser,
    password: prev.password || "",
    area: next.area,
    nodeStart: next.nodeStart,
    nodeEnd: next.nodeEnd,
    pollIntervalMs: next.pollIntervalMs,
    timeoutMs: next.timeoutMs,
  };
  await db.query(
    `UPDATE devices SET config = ?::jsonb, enabled = ?, updated_at = NOW() WHERE id = ?`,
    [JSON.stringify(merged), next.enabled, row.id],
  );
  return { ...next, deviceId: row.id };
};

const toPublicConfig = (config) => ({ ...config });

const toLinkOptions = (config) => ({
  host: config.host,
  port: config.port,
  loginUser: config.loginUser,
  timeoutMs: config.timeoutMs,
});

module.exports = {
  SETTING_KEYS,
  DEFAULTS,
  getConfig,
  saveConfig,
  sanitizeInput,
  toPublicConfig,
  toLinkOptions,
  mapFromStore,
  listSoyalLinkConfigs,
  listEnabledSoyalLinkConfigs,
  getDeviceConfigById,
  configFromDeviceRow,
  migrateLegacySettingsToDeviceIfNeeded,
};
