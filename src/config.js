/**
 * 配置管理模組
 *
 * 統一管理所有環境變數和配置選項
 * 提供類型轉換和預設值處理
 */

const path = require("path");
const dotenv = require("dotenv");

// 載入環境變數
dotenv.config({
  path: process.env.ENV_FILE || path.resolve(process.cwd(), ".env"),
  quiet: true,
});

/** 出貨 WinSW／安裝環境通常為 `NODE_ENV: "production"`；其餘視為非 production（較詳細的 debug／連線 log） */
const isProduction = process.env.NODE_ENV === "production";

/**
 * 轉換為數字
 * @param {string|number} value - 要轉換的值
 * @param {number} fallback - 預設值
 * @returns {number} 轉換後的數字
 */
const toNumber = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * 轉換為布林值
 * @param {string|boolean} value - 要轉換的值
 * @param {boolean} fallback - 預設值
 * @returns {boolean} 轉換後的布林值
 */
const toBoolean = (value, fallback) => {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    return lower === "true" || lower === "1" || lower === "yes";
  }
  return fallback;
};

/**
 * 取得環境變數（帶預設值）
 * @param {string} key - 環境變數鍵名
 * @param {*} defaultValue - 預設值
 * @returns {string} 環境變數值或預設值
 */
const getEnv = (key, defaultValue) => {
  return process.env[key] || defaultValue;
};

const requirePort = (key, raw) => {
  const value = String(raw).trim();
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${key} 必須是 1 至 65535 的整數`);
  }
  return port;
};

/** 將 24h、7d、30m 等字串轉為毫秒 */
const parseDurationToMs = (value, fallbackMs) => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  const raw = String(value || "").trim();
  const match = raw.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  return amount * multipliers[unit];
};

/**
 * 伺服器配置
 */
const server = {
  host: getEnv("HOST", "0.0.0.0"),
  port: requirePort("PORT", getEnv("PORT", "4000")),
  nodeEnv: getEnv("NODE_ENV", "development"),
};

/** 產品版型號來自程式 catalog，不允許透過 API 修改。 */
const deviceModelsLocked = isProduction;
/** 設備啟用／停用僅開發環境；正式環境略過 enabled 閘門且不提供切換 UI */
const deviceEnableFeature = !isProduction;

/**
 * Modbus 配置
 */
const modbus = {
  // 設備連線資訊由前端 API 請求中提供，此處僅保留全域設定
  timeout: 10000,
};

/**
 * 資料庫配置
 */
const database = {
  host: getEnv("DB_HOST", "127.0.0.1"),
  port: toNumber(getEnv("DB_PORT"), 5433),
  user: getEnv("DB_USER", "postgres"),
  password: getEnv("DB_PASSWORD", "postgres"),
  database: getEnv("DB_NAME", "ba_system"),
  runSchemaPatches: getEnv("DB_RUN_SCHEMA_PATCHES", "true") !== "false",
  connectionLimit: 10,
  waitForConnections: true,
  queueLimit: 0,
};

/**
 * JWT 配置
 */
const JWT_REFRESH_THRESHOLD = "24h";

const jwt = {
  secret: getEnv("JWT_SECRET", "your-secret-key-change-in-production"),
  expiresIn: getEnv("JWT_EXPIRES_IN", "7d"),
  refreshThreshold: JWT_REFRESH_THRESHOLD,
  refreshThresholdMs: parseDurationToMs(
    JWT_REFRESH_THRESHOLD,
    24 * 60 * 60 * 1000,
  ),
};

/**
 * 設備連線密碼加密（與 JWT_SECRET 分離；HA／備援機須相同）
 * 舊站可能使用範例金鑰；新安裝精靈建立管理員時配置獨立金鑰。
 */
const defaultDeviceSecretsKey = "dev-device-secrets-key-change-in-production";
const deviceSecretsKey = getEnv("DEVICE_SECRETS_KEY", defaultDeviceSecretsKey);
const deviceSecrets = {
  key: deviceSecretsKey,
  usesDefaultKey: deviceSecretsKey === defaultDeviceSecretsKey,
};

/**
 * API 全站限流（每 IP 滑動窗口）
 * RATE_LIMIT_MAX / RATE_LIMIT_WINDOW_MS 可覆寫；壓測可暫時提高 max。
 */
const rateLimit = {
  windowMs: toNumber(getEnv("RATE_LIMIT_WINDOW_MS"), 15 * 60 * 1000),
  max: toNumber(getEnv("RATE_LIMIT_MAX"), 5000),
};

/**
 * CORS 配置
 */
const cors = {
  origins: [
    ...getEnv("CORS_ORIGINS", "http://localhost:3000").split(",").map((origin) => origin.trim()).filter(Boolean),
    ...(isProduction ? [] : [3000, 3001].flatMap((port) =>
      ["localhost", "127.0.0.1", "[::1]"].map((host) => `http://${host}:${port}`)
    )),
  ],
};

/**
 * 功能旗標（YSCP 外部資料庫）
 * 預設 false；設為 true 時才連外部 CMS DB。
 */
const features = {
  enableYscpDatabase: toBoolean(getEnv("ENABLE_YSCP_DATABASE"), false),
};

const DEFAULT_YSCP_HOST = "192.168.2.2";

const normalizeYscpHost = (raw) =>
  String(raw ?? DEFAULT_YSCP_HOST)
    .trim()
    .replace(/^https?:\/\//i, "")
    .split("/")[0]
    .split(":")[0] || DEFAULT_YSCP_HOST;

/**
 * YSCP／外部平台（Bootstrap；由安裝精靈寫入 .env，變更後須重啟服務）
 */
const yscpHost = normalizeYscpHost(getEnv("YSCP_HOST", DEFAULT_YSCP_HOST));

const DEFAULT_YSCP_EVENT_TYPES = [130, 131, 131622, 196899, 198914];

const normalizeYscpEventDest = (raw) => {
  try {
    const url = new URL(raw);
    if (url.hostname === "0.0.0.0") {
      url.hostname = "127.0.0.1";
    }
    return url.toString();
  } catch {
    return raw;
  }
};

const yscp = {
  host: `https://${yscpHost}`,
  hostRaw: yscpHost,
  accessKey: getEnv("YSCP_AK", ""),
  secretKey: getEnv("YSCP_SK", ""),
  apiVersion: "v1",
  rejectUnauthorized: false,
  eventDest: normalizeYscpEventDest(
    `http://127.0.0.1:${server.port}/api/yscp/event-receiver`,
  ),
  eventTypes: DEFAULT_YSCP_EVENT_TYPES,
  eventToken: "anything",
  dbRetryIntervalMs: 30000,
};

const externalDatabase = {
  host: yscpHost,
  port: 5432,
  user: "postgres",
  password: getEnv("YSCP_DB_PASSWORD", ""),
  database: "cms",
  connectionLimit: 10,
};

/**
 * 授權部署樣貌：與前端產品線對應，決定本後端可正規化／啟用的 feature keys
 * - central：智慧管理平台（全模組）
 * - construction：工地管理平台（子集）
 */
const resolveLicenseDeploymentProfile = () => {
  const raw = String(
    getEnv("LICENSE_DEPLOYMENT_PROFILE", "central") || "central",
  )
    .trim()
    .toLowerCase();
  return raw === "construction" ? "construction" : "central";
};

/**
 * 授權配置
 * LICENSE_OPEN_ALL_FEATURES=true 時暫時開放所有功能（不檢查授權帳本與額度）
 */
const license = {
  openAllFeatures: toBoolean(getEnv("LICENSE_OPEN_ALL_FEATURES"), false),
  deploymentProfile: resolveLicenseDeploymentProfile(),
  // 一點授權只用於一處：同一 Modbus 點位不可綁在兩個地點系統（開發／測試可設 false 放寬，放寬時池內去重只計一次）
  pointExclusivity: toBoolean(getEnv("LICENSE_POINT_EXCLUSIVITY"), true),
  // 授權平台 API（線上啟用）Base URL，例如 https://api.yenshow.com/api/license
  platformApiBaseUrl: getEnv("LICENSE_PLATFORM_API_BASE_URL", ""),
  // 授權平台 API 逾時（毫秒）
  platformTimeoutMs: 10000,
  // 離線授權回應檔驗簽用（HMAC-SHA256）
  signSecret: getEnv("LICENSE_SIGN_SECRET", ""),
};

/**
 * 地點綁定
 * LOCATION_ROSTER_DEVICE_EXCLUSIVITY=false 時允許門禁機／701 門點跨地點混用（測試設備不足）
 */
const location = {
  rosterDeviceExclusivity: toBoolean(
    getEnv("LOCATION_ROSTER_DEVICE_EXCLUSIVITY"),
    true,
  ),
};

/**
 * 701 LOG_BYPASS 事件接收（TCP；與 HTTP API 分離）
 * 固定 0.0.0.0:8033；授權＋有 701 設備時由 licenseRuntime reconcile 啟動（不需 .env）
 */
const soyalEvents = {
  listenerEnabled: true,
  listenHost: "0.0.0.0",
  listenPort: 8033,
};

/** 1–65535 埠；優先讀 PORT 鍵，否則從舊版 *_BASE_URL 解析（相容） */
const mediaMtxPort = (portKey, legacyUrlKey, fallback) => {
  const fromPort = getEnv(portKey, "").trim();
  if (fromPort) {
    return requirePort(portKey, fromPort);
  }
  const legacy = getEnv(legacyUrlKey, "").trim();
  if (legacy) {
    try {
      const u = new URL(legacy);
      if (u.port) {
        return Math.min(65535, Math.max(1, toNumber(u.port, fallback)));
      }
    } catch {
      // ignore
    }
  }
  return fallback;
};

/**
 * MediaMTX（後端 Control API 固定本機；瀏覽器 WHEP 走前端同源 /mediamtx）
 */
const mediaMTX = {
  apiPort: mediaMtxPort("MEDIAMTX_API_PORT", "MEDIAMTX_API_BASE_URL", 9997),
  webrtcPort: mediaMtxPort("MEDIAMTX_WEBRTC_PORT", "", 8889),
  timeoutMs: 10000,
};
mediaMTX.apiBaseUrl = `http://127.0.0.1:${mediaMTX.apiPort}`;

/**
 * 梯控 HCNetSDK（Windows x64）
 */
const ladderSdk = {
  hcnetSdkRoot: getEnv(
    "HCNETSDK_ROOT",
    path.resolve(process.cwd(), "sdk", "hcnet-sdk"),
  ),
  bridgeExePath: getEnv("LADDER_SDK_BRIDGE_EXE", ""),
};

/**
 * 營運事件保留（已棄用獨立直刪）
 * 事件持續保留。排程僅產出報表歸檔。
 * OPERATIONAL_EVENTS_RETENTION_DAYS 僅相容讀取，不再驅動排程。
 */
const operationalEvents = {
  retentionDays: toNumber(
    getEnv("OPERATIONAL_EVENTS_RETENTION_DAYS", "90"),
    90,
  ),
};

const isup = {
  key: getEnv("ISUP_KEY", ""),
  listenIp: getEnv("ISUP_LISTEN_IP", "0.0.0.0"),
  listenPort: toNumber(getEnv("ISUP_LISTEN_PORT", "7660"), 7660),
  alarmPort: toNumber(getEnv("ISUP_ALARM_PORT", "7663"), 7663),
  advertiseIp: getEnv("ISUP_ADVERTISE_IP", "192.168.2.8"),
  alarmProtocol: getEnv("ISUP_ALARM_PROTOCOL", "mqtt"),
  bridgeExePath: getEnv("ISUP_BRIDGE_EXE", ""),
};

/** PDA 掃衣 APK（HTTP scan + Socket.IO /pda-agent） */
const pda = {
  agentKey: getEnv("PDA_AGENT_KEY", ""),
};

/**
 * 對講系統 SIP（層 2 手動／警報語音廣播）
 */
const intercom = {
  /** false 時僅振鈴，不嘗試 RTP 播放 */
  alertBroadcastEnabled: toBoolean(
    getEnv("INTERCOM_ALERT_BROADCAST_ENABLED") ||
      getEnv("ACCESS_SECURITY_ALERT_BROADCAST_ENABLED"),
    true,
  ),
  /** 預設 raw PCM；相容舊 ACCESS_SECURITY_*／assets/access-security */
  alertAudioPath: path.resolve(
    process.cwd(),
    getEnv("INTERCOM_ALERT_AUDIO_PATH") ||
      getEnv("ACCESS_SECURITY_ALERT_AUDIO_PATH") ||
      path.join("assets", "intercom", "alert-broadcast.pcm"),
  ),
  /** 廣播模式：等待室內機接聽的最長毫秒 */
  alertAnswerMs: toNumber(
    getEnv("INTERCOM_ALERT_ANSWER_MS") ||
      getEnv("ACCESS_SECURITY_ALERT_ANSWER_MS"),
    45000,
  ),
};

module.exports = {
  server,
  isProduction,
  deviceModelsLocked,
  deviceEnableFeature,
  modbus,
  database,
  jwt,
  deviceSecrets,
  rateLimit,
  features,
  yscp,
  externalDatabase,
  license,
  location,
  soyalEvents,
  mediaMTX,
  ladderSdk,
  operationalEvents,
  isup,
  pda,
  intercom,
  cors,
  serverHost: server.host,
  serverPort: server.port,
};
