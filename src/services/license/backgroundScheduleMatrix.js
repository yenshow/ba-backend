/**
 * 授權 → 背景排程／監控啟停矩陣（SSOT）。
 * 僅 backup 為平台恆啟；其餘由 licenseRuntime reconcile 依聯集決定。
 */

/** 會用到 devices／controllers 的 feature（不含僅 multimedia 座位數） */
const DEVICE_FEATURES = Object.freeze([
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
  "intercom",
  "security",
]);

/**
 * 會產生／處理 alerts 的模組（略寬：含連線離線與 DI/DO／snapshot 來源）。
 * 與 DEVICE_FEATURES 對齊，避免已授權模組漏跑警報管線。
 */
const ALERT_FEATURES = DEVICE_FEATURES;

/** ISAPI 訂閱／設備校時相關。火災檢測 TMA 不在此日排程，由 isapiSubscribeHub profile thermal_tma（feature surveillance）啟停。 */
const ISAPI_FEATURES = Object.freeze([
  "people_counting",
  "roll_call",
  "vehicle_access",
  "intercom",
]);

/** ISUP PDA 掃碼（車輛） */
const ISUP_FEATURES = Object.freeze(["vehicle_access"]);

/** 匯出／對接 event_type → 所需 feature（alerts／operational 用聯集） */
const EXPORT_EVENT_TYPE_FEATURES = Object.freeze({
  access_control: ["people_counting"],
  energy: ["energy"],
  vehicle: ["vehicle_access"],
  environment: ["environment"],
  alerts: ALERT_FEATURES,
  operational: DEVICE_FEATURES,
});

const featureSet = (features) =>
  new Set(
    Array.isArray(features)
      ? features.filter((k) => typeof k === "string")
      : [],
  );

const hasAnyFeature = (features, keys) => {
  if (!keys?.length) return false;
  const set = featureSet(features);
  return keys.some((key) => set.has(key));
};

const needsAlertPipeline = (features) =>
  hasAnyFeature(features, ALERT_FEATURES);

const needsIsapiTimeSync = (features) =>
  hasAnyFeature(features, ISAPI_FEATURES);

const needsIsupListen = (features) =>
  hasAnyFeature(features, ISUP_FEATURES);

const isExportEventTypeLicensed = (features, eventType) => {
  const keys = EXPORT_EVENT_TYPE_FEATURES[String(eventType || "").trim()];
  if (!keys) return false;
  return hasAnyFeature(features, keys);
};

module.exports = {
  DEVICE_FEATURES,
  ALERT_FEATURES,
  ISAPI_FEATURES,
  ISUP_FEATURES,
  EXPORT_EVENT_TYPE_FEATURES,
  hasAnyFeature,
  needsAlertPipeline,
  needsIsapiTimeSync,
  needsIsupListen,
  isExportEventTypeLicensed,
};
