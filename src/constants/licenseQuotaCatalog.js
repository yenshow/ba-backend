/**
 * 授權額度目錄（SSOT）：每個 Feature 的額度單位、共用點數池成員、「未設額度」時的預設限制。
 * 新增 Modbus 點數系統只需加入 `licenseQuotaSystems.js` 的 MODBUS_POINT_SYSTEM_TYPES。
 * 契約：docs/30-contracts/license-authorization.md §3
 */
const {
  MODBUS_POINT_SYSTEM_TYPES,
  MODBUS_POINT_SYSTEM_TYPE_SET,
} = require("./licenseQuotaSystems");

/** devices＝台；pool＝共用點數池的點；elevator＝台（點數另走共用池） */
const QUOTA_UNITS = Object.freeze({
  devices: "devices",
  pool: "pool",
  elevator: "elevator",
});

/** 共用點數池在授權 quotas 中的保留鍵：`quotas.points_pool.maxPoints`（各 LK 加總） */
const QUOTA_POOL_KEY = "points_pool";

/**
 * 以「點」計額度並併入共用池的 Feature：基礎設施 Modbus 系統＋環境品質＋能源。
 * 電梯樓層偵測 DI 點也計入池，但電梯「台」仍走 `elevator.maxDevices`。
 */
const POOL_POINT_FEATURES = Object.freeze([
  ...MODBUS_POINT_SYSTEM_TYPES,
  "environment",
  "energy",
]);
const POOL_POINT_FEATURE_SET = new Set(POOL_POINT_FEATURES);

const isPoolPointFeature = (featureKey) => POOL_POINT_FEATURE_SET.has(featureKey);

/** 未設額度時視為 0（完全不允許）的 Feature；其餘未設＝不限 */
const UNSET_LIMIT_ZERO_FEATURES = new Set(["multimedia"]);

const getQuotaUnit = (featureKey) => {
  if (featureKey === "elevator") return QUOTA_UNITS.elevator;
  if (isPoolPointFeature(featureKey) || MODBUS_POINT_SYSTEM_TYPE_SET.has(featureKey)) {
    return QUOTA_UNITS.pool;
  }
  return QUOTA_UNITS.devices;
};

/** @returns {number|null} 未設額度時的上限：null＝不限 */
const getUnsetLimit = (featureKey) =>
  UNSET_LIMIT_ZERO_FEATURES.has(featureKey) ? 0 : null;

const toLimit = (raw) => {
  if (raw == null || raw === "") return null;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/**
 * 單一 Feature「台」的實際上限（單一實作；閘門與 GET /api/license 的 limits 共用）。
 * 點數一律走共用池（`resolvePoolLimit`），因此池內 Feature（基礎設施／環境／能源）沒有個別上限（null）。
 * 已設定的台數優先；未設定時依目錄預設（multimedia 為 0，其餘 null＝不限）。
 * @returns {number|null}
 */
const resolveLimit = (quotas, featureKey) => {
  if (isPoolPointFeature(featureKey)) return null;
  const configured = toLimit(quotas?.[featureKey]?.maxDevices);
  if (configured != null) return configured;
  return getUnsetLimit(featureKey);
};

/** 共用點數池上限；未設定＝不限（null） */
const resolvePoolLimit = (quotas) => toLimit(quotas?.[QUOTA_POOL_KEY]?.maxPoints);

/** feature → { maxDevices }（null＝不限），供 GET /api/license 的 limits */
const buildLimitMap = (quotas, featureKeys) =>
  Object.fromEntries(
    featureKeys.map((key) => [key, { maxDevices: resolveLimit(quotas, key) }]),
  );

/** feature → 額度單位（供 GET /api/license 的 quotaUnits） */
const buildQuotaUnitMap = (featureKeys) =>
  Object.fromEntries(featureKeys.map((key) => [key, getQuotaUnit(key)]));

module.exports = {
  QUOTA_POOL_KEY,
  POOL_POINT_FEATURES,
  isPoolPointFeature,
  getQuotaUnit,
  getUnsetLimit,
  resolveLimit,
  resolvePoolLimit,
  buildLimitMap,
  buildQuotaUnitMap,
};
