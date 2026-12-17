/**
 * 授權 Feature Key 清單與正規化（純函式，無 DB）。
 * 契約：docs/30-contracts/license-authorization.md §2
 */
const { QUOTA_POOL_KEY } = require("../../constants/licenseQuotaCatalog");

/**
 * 智慧管理平台（central）：本後端可正規化與授權控管的全部 feature keys。
 * 對應 `requireFeature` 與 server 掛載之 API。
 */
const FEATURE_KEYS_CENTRAL = [
  "people_counting",
  "roll_call",
  "elevator",
  "lighting",
  "hvac",
  "air_circulation",
  "drainage",
  "power",
  "energy",
  "fire",
  "emergency_rescue",
  "smoke_alarm",
  "environment",
  "surveillance",
  "vehicle_access",
  "multimedia",
  "intercom",
  "security",
];

/** 本實例 API／授權檢查可用的 feature keys（雙前端並跑時不因 deployment profile 縮減） */
const getActiveFeatureKeys = () => FEATURE_KEYS_CENTRAL;

/** 舊 license 鍵讀取時正規化 */
const FEATURE_KEY_ALIASES = {
  access_security: "intercom",
};

/** 額度欄位：共用點數池只有 maxPoints（點）；其餘 Feature 只有 maxDevices（台） */
const quotaFieldOf = (key) => (key === QUOTA_POOL_KEY ? "maxPoints" : "maxDevices");

const parseStringValue = (value) => {
  if (value == null) return null;
  const raw = String(value).trim();
  return raw ? raw : null;
};

const normalizeFeatureArray = (arr) => {
  const raw = Array.isArray(arr)
    ? arr
        .filter((x) => typeof x === "string")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((key) => FEATURE_KEY_ALIASES[key] || key)
    : [];
  const allowed = getActiveFeatureKeys();
  return [...new Set(raw.filter((key) => allowed.includes(key)))];
};

const toQuotaInt = (value) => {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const asInt = Math.floor(n);
  return asInt >= 0 ? asInt : null;
};

/**
 * 正規化 quotas：只留允許的 feature key（外加共用點數池保留鍵 `points_pool`）與非負整數欄位；
 * `0` 代表完全不允許，必須保留
 */
const normalizeQuotasObject = (quotas) => {
  const obj =
    quotas && typeof quotas === "object" && !Array.isArray(quotas) ? quotas : {};
  const allowed = getActiveFeatureKeys();

  const normalized = {};
  for (const key of Object.keys(obj)) {
    if (key !== QUOTA_POOL_KEY && !allowed.includes(key)) continue;
    const q = obj[key];
    if (!q || typeof q !== "object" || Array.isArray(q)) continue;

    const field = quotaFieldOf(key);
    const n = toQuotaInt(q[field]);
    if (n != null) normalized[key] = { [field]: n };
  }
  return normalized;
};

const isValidQuotaValue = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * 嚴格檢查平台回傳的 quotas（啟用前使用；與寬鬆的 normalizeQuotasObject 不同，不修正任何值）。
 * 已知 key（允許的 feature key＋`points_pool`）若帶有額度欄位，必須是非負安全整數（number）；
 * 負數、小數、字串、超出安全整數範圍一律視為無效。未知 key 與未使用的欄位忽略。
 * @returns {{ ok: true } | { ok: false, invalid: Array<{ key: string, field: string, value: unknown }> }}
 */
const validateQuotasStrict = (quotas) => {
  if (quotas == null) return { ok: true };
  if (typeof quotas !== "object" || Array.isArray(quotas)) {
    return { ok: false, invalid: [{ key: "quotas", field: "", value: quotas }] };
  }
  const allowed = getActiveFeatureKeys();
  const invalid = [];
  for (const key of Object.keys(quotas)) {
    if (key !== QUOTA_POOL_KEY && !allowed.includes(key)) continue;
    const entry = quotas[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      invalid.push({ key, field: "", value: entry });
      continue;
    }
    const field = quotaFieldOf(key);
    if (entry[field] == null) continue; // 未提供該欄位（undefined／null）視為未設定
    if (!isValidQuotaValue(entry[field])) {
      invalid.push({ key, field, value: entry[field] });
    }
  }
  return invalid.length ? { ok: false, invalid } : { ok: true };
};

module.exports = {
  FEATURE_KEYS_CENTRAL,
  validateQuotasStrict,
  quotaFieldOf,
  getActiveFeatureKeys,
  parseStringValue,
  normalizeFeatureArray,
  normalizeQuotasObject,
};
