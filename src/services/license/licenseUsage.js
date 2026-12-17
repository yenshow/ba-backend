/**
 * 授權用量（單一實作）：設備→Feature 對應、單位計數、用量快照。
 *
 * - `loadUsageSnapshot` 一次讀取設備與地點系統（可只讀其中一部分）。
 * - `usedUnitsFor`／`usedPoolPoints` 等為純函式，`getUsageSummary` 與各額度斷言共用。
 * 契約：docs/30-contracts/license-authorization.md §3
 */
const db = require("../../database/db");
const { parseConfig } = require("../../utils/deviceHelpers");
const {
  collectConfiguredBitPointsFromSystemConfig,
  normalizeModbusRegisterType: normalizeRegisterType,
} = require("../devices/modbusDiDoConfig");
const { isValidEnergyParameterKey } = require("../../constants/energyParameterCatalog");
const {
  MODBUS_POINT_SYSTEM_TYPES,
  MODBUS_POINT_SYSTEM_TYPE_SET,
} = require("../../constants/licenseQuotaSystems");
const {
  CAMERA_CATEGORY_PEOPLE_COUNTING,
  CAMERA_CATEGORY_LICENSE_PLATE,
  CAMERA_CATEGORY_NVR,
  CAMERA_CATEGORY_FIRE_DETECTION,
  CAMERA_SURVEILLANCE_CATEGORY_SET,
} = require("../../constants/cameraModelCategories");

const LOCATION_USAGE_SYSTEM_TYPES = [
  ...MODBUS_POINT_SYSTEM_TYPES,
  "elevator",
  "roll_call",
];

const normalizeFeatureKey = (v) => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s : null;
};

const normalizeCategoryCode = (v) => String(v || "").trim().toLowerCase();

const parseJsonish = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  return parseConfig(value) || {};
};

// ---------------------------------------------------------------------------
// 設備 → 額度 Feature
// ---------------------------------------------------------------------------

const isHcnetProtocol = (deviceConfig, modelConfig) =>
  String(deviceConfig?.protocol || modelConfig?.protocol || "")
    .trim()
    .toLowerCase() === "hcnet_sdk";

const isNvrCamera = (deviceConfig, categoryCode) =>
  String(deviceConfig?.is_nvr).toLowerCase() === "true" ||
  normalizeCategoryCode(categoryCode) === CAMERA_CATEGORY_NVR;

const isEnergyMeterKind = (modelConfig, deviceConfig) => {
  const kind = String(modelConfig?.meterKind || deviceConfig?.meterKind || "")
    .trim()
    .toLowerCase();
  return kind === "electricity" || kind === "water";
};

/**
 * 由 type_code＋型號分類／meterKind／protocol 推出額度 Feature。
 * 攝影機以型號分類為準，不另存、不覆寫。
 */
const resolveQuotaFeature = ({
  typeCode,
  categoryCode,
  modelConfig,
  deviceConfig,
} = {}) => {
  const code = normalizeFeatureKey(typeCode);
  if (!code) return null;

  if (code === "camera") {
    if (isNvrCamera(deviceConfig, categoryCode)) return null;
    const cat = normalizeCategoryCode(categoryCode);
    if (cat === CAMERA_CATEGORY_PEOPLE_COUNTING) return "people_counting";
    if (cat === CAMERA_CATEGORY_LICENSE_PLATE) return "vehicle_access";
    if (cat === CAMERA_CATEGORY_FIRE_DETECTION) return "surveillance";
    if (CAMERA_SURVEILLANCE_CATEGORY_SET.has(cat)) return "surveillance";
    return null;
  }
  if (code === "access_control") return "people_counting";
  if (code === "video_intercom") return "intercom";
  if (code === "controller") {
    return isHcnetProtocol(deviceConfig, modelConfig) ? "elevator" : null;
  }
  if (code === "sensor") {
    return isEnergyMeterKind(modelConfig, deviceConfig) ? "energy" : "environment";
  }
  return null;
};

// ---------------------------------------------------------------------------
// 單位計數（純函式）
// ---------------------------------------------------------------------------

/** 感測器／表計 enabled 參數點數 */
const countEnabledSensorPoints = (deviceConfig, modelConfig) => {
  const energy = isEnergyMeterKind(modelConfig, deviceConfig);
  const loggingValues =
    (Array.isArray(deviceConfig?.logging?.values) &&
    deviceConfig.logging.values.length > 0
      ? deviceConfig.logging.values
      : null) ||
    (Array.isArray(modelConfig?.logging?.values) ? modelConfig.logging.values : []);

  if (loggingValues.length > 0) {
    return loggingValues.filter((v) => {
      if (!v || v.enabled === false) return false;
      if (energy) return isValidEnergyParameterKey(v.name);
      return true;
    }).length;
  }

  const params = Array.isArray(modelConfig?.sensorParameters)
    ? modelConfig.sensorParameters
    : Array.isArray(deviceConfig?.sensorParameters)
      ? deviceConfig.sensorParameters
      : [];
  return params.filter((p) => {
    const addr = p?.modbusConfig?.address;
    if (addr === undefined || addr === null) return false;
    if (energy) return isValidEnergyParameterKey(p.type);
    return true;
  }).length;
};

const primaryDeviceIdFromSystemConfig = (systemConfig) => {
  const cfg = systemConfig && typeof systemConfig === "object" ? systemConfig : {};
  const primary = Number(Array.isArray(cfg.device_ids) ? cfg.device_ids[0] : NaN);
  return Number.isFinite(primary) && primary > 0 ? primary : null;
};

/** 基礎設施一筆 location_systems 綁定的點位鍵集合（bit + holding/input；`deviceId:registerType:address`） */
const collectModbusSystemPointKeys = (systemConfig) => {
  const cfg = parseJsonish(systemConfig);
  const keys = new Set();
  const add = (deviceId, registerType, address) => {
    if (!deviceId || !registerType || !Number.isFinite(address) || address < 0) {
      return;
    }
    keys.add(`${deviceId}:${registerType}:${address}`);
  };

  for (const p of collectConfiguredBitPointsFromSystemConfig(cfg)) {
    add(p.deviceId, p.registerType, p.address);
  }

  const defaultDeviceId = primaryDeviceIdFromSystemConfig(cfg);
  const statusPoints =
    cfg.status_points && typeof cfg.status_points === "object"
      ? cfg.status_points
      : {};
  for (const def of Object.values(statusPoints)) {
    if (!def || typeof def !== "object") continue;
    const registerType = normalizeRegisterType(def.registerType || def.type);
    if (registerType !== "holding" && registerType !== "input") continue;
    const address = Number(def.address);
    let deviceId = defaultDeviceId;
    if (def.deviceId != null && def.deviceId !== "") {
      const own = Number(def.deviceId);
      if (Number.isFinite(own) && own > 0) deviceId = own;
    }
    add(deviceId, registerType, address);
  }

  return keys;
};

/** 基礎設施一筆 location_systems 的點數（系統內位址去重） */
const countModbusSystemPoints = (systemConfig) =>
  collectModbusSystemPointKeys(systemConfig).size;

/** 電梯樓層偵測 DI 點（與 runtime 讀取區間／floors[].di_address 對齊） */
const countElevatorFloorDiPoints = (systemConfig) => {
  const cfg = parseJsonish(systemConfig);
  const fd = cfg.floor_detection && typeof cfg.floor_detection === "object"
    ? cfg.floor_detection
    : {};
  const floors = Array.isArray(cfg.floors) ? cfg.floors : [];
  const addrs = new Set();
  for (const floor of floors) {
    const a = Number(floor?.di_address ?? floor?.diAddress);
    if (Number.isFinite(a) && a >= 0) addrs.add(a);
  }
  if (addrs.size > 0) return addrs.size;

  const start = Number(fd.point_start ?? fd.pointStart);
  const endRaw = fd.point_end ?? fd.pointEnd;
  const end = Number(endRaw);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return end - start + 1;
  }
  if (Number.isFinite(start) && floors.length > 0) {
    return floors.length;
  }
  return 0;
};

/** 時段簽到地點綁定的門禁機 id（正整數） */
const collectRollCallDeviceIds = (systemConfig) => {
  const cfg = parseJsonish(systemConfig);
  const list = Array.isArray(cfg.device_ids) ? cfg.device_ids : [];
  const ids = [];
  for (const raw of list) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) ids.push(n);
  }
  return ids;
};

/** 單一地點系統設定換算成額度單位（點）；roll_call／電梯以外的非 Modbus 系統為 0 */
const countSystemUnits = (systemType, systemConfig) => {
  if (systemType === "elevator") return countElevatorFloorDiPoints(systemConfig);
  if (MODBUS_POINT_SYSTEM_TYPE_SET.has(systemType)) {
    return countModbusSystemPoints(systemConfig);
  }
  return 0;
};

// ---------------------------------------------------------------------------
// 用量快照
// ---------------------------------------------------------------------------

const SNAPSHOT_PARTS = Object.freeze({
  devices: "devices",
  systems: "systems",
  multimedia: "multimedia",
});

const DEFAULT_SNAPSHOT_PARTS = [SNAPSHOT_PARTS.devices, SNAPSHOT_PARTS.systems];

/**
 * 一次讀取用量所需資料。
 * @param {{ query?: Function, parts?: string[] }} [opts] — parts：devices／systems／multimedia
 */
const loadUsageSnapshot = async ({
  query = db.query.bind(db),
  parts = DEFAULT_SNAPSHOT_PARTS,
} = {}) => {
  const want = new Set(parts);
  const snapshot = { devices: [], systems: [], multimediaSeats: 0 };

  if (want.has(SNAPSHOT_PARTS.devices)) {
    const rows = await query(
      `SELECT d.id, d.type_code, d.config, dm.category_code, dm.config AS model_config
       FROM active_devices d
       LEFT JOIN device_models dm ON dm.id = d.model_id`,
    );
    snapshot.devices = (rows || []).map((row) => {
      const deviceConfig = parseJsonish(row.config);
      const modelConfig = parseJsonish(row.model_config);
      return {
        id: Number(row.id),
        typeCode: row.type_code,
        categoryCode: row.category_code,
        deviceConfig,
        modelConfig,
        feature: resolveQuotaFeature({
          typeCode: row.type_code,
          categoryCode: row.category_code,
          deviceConfig,
          modelConfig,
        }),
      };
    });
  }

  if (want.has(SNAPSHOT_PARTS.systems)) {
    const rows = await query(
      `SELECT id, system_type, system_config
       FROM active_location_systems
       WHERE system_type = ANY($1::text[])`,
      [LOCATION_USAGE_SYSTEM_TYPES],
    );
    snapshot.systems = (rows || []).map((row) => ({
      id: Number(row.id),
      systemType: row.system_type,
      config: parseJsonish(row.system_config),
    }));
  }

  if (want.has(SNAPSHOT_PARTS.multimedia)) {
    const multimediaWallSeatService = require("../multimedia/multimediaWallSeatService");
    snapshot.multimediaSeats = await multimediaWallSeatService.countActiveSeats();
  }

  return snapshot;
};

const toIdSet = (ids) =>
  new Set(
    (Array.isArray(ids) ? ids : [ids])
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0),
  );

const devicesOf = (snapshot, excludeDeviceIds) => {
  const excluded = toIdSet(excludeDeviceIds);
  return snapshot.devices.filter((d) => !excluded.has(d.id));
};

const systemsOf = (snapshot, systemType, excludeSystemId) =>
  snapshot.systems.filter(
    (s) =>
      s.systemType === systemType &&
      (excludeSystemId == null || s.id !== Number(excludeSystemId)),
  );

/** 感測器（環境／能源）enabled 參數點數 */
const usedSensorPoints = (snapshot, featureKey, { excludeDeviceIds } = {}) =>
  devicesOf(snapshot, excludeDeviceIds)
    .filter((d) => d.typeCode === "sensor" && d.feature === featureKey)
    .reduce(
      (sum, d) => sum + countEnabledSensorPoints(d.deviceConfig, d.modelConfig),
      0,
    );

/** 時段簽到綁定的門禁機（DISTINCT），可再併入額外 device id */
const usedRollCallDeviceIds = (
  snapshot,
  { excludeSystemId = null, extraDeviceIds = [] } = {},
) => {
  const ids = new Set(toIdSet(extraDeviceIds));
  for (const system of systemsOf(snapshot, "roll_call", excludeSystemId)) {
    for (const id of collectRollCallDeviceIds(system.config)) ids.add(id);
  }
  return ids;
};

/** 某地點系統類型（Modbus 點數系統或電梯）目前的點數合計 */
const usedSystemUnits = (snapshot, systemType, { excludeSystemId = null } = {}) =>
  systemsOf(snapshot, systemType, excludeSystemId).reduce(
    (sum, s) => sum + countSystemUnits(systemType, s.config),
    0,
  );

/**
 * 共用點數池目前用量：
 * - 基礎設施 Modbus 點：跨系統以 `(deviceId, registerType, address)` 全域去重
 * - 環境／能源感測器 enabled 參數點
 * - 電梯樓層偵測 DI 點
 * 可帶入「即將寫入」的系統設定（extraSystem）或感測器點（extraSensorPoints）試算寫入後的用量。
 * @param {object} snapshot
 * @param {{
 *   excludeDeviceIds?: number[], excludeSystemId?: number|null,
 *   extraSystem?: { systemType: string, config: object }|null, extraSensorPoints?: number
 * }} [opts]
 */
const usedPoolPoints = (
  snapshot,
  { excludeDeviceIds, excludeSystemId = null, extraSystem = null, extraSensorPoints = 0 } = {},
) => {
  const modbusKeys = new Set();
  let elevatorPoints = 0;
  const addSystem = (systemType, config) => {
    if (systemType === "elevator") {
      elevatorPoints += countElevatorFloorDiPoints(config);
      return;
    }
    if (MODBUS_POINT_SYSTEM_TYPE_SET.has(systemType)) {
      for (const key of collectModbusSystemPointKeys(config)) modbusKeys.add(key);
    }
  };

  for (const system of snapshot.systems) {
    if (excludeSystemId != null && system.id === Number(excludeSystemId)) continue;
    addSystem(system.systemType, system.config);
  }
  if (extraSystem) addSystem(extraSystem.systemType, parseJsonish(extraSystem.config));

  const sensorPoints =
    usedSensorPoints(snapshot, "environment", { excludeDeviceIds }) +
    usedSensorPoints(snapshot, "energy", { excludeDeviceIds }) +
    extraSensorPoints;

  return modbusKeys.size + elevatorPoints + sensorPoints;
};

/**
 * 找出與其他基礎設施系統重複綁定的點位（一點授權只用於一處）。
 * @returns {Array<{ key: string, systemId: number, systemType: string }>}
 */
const findBoundPointConflicts = (
  snapshot,
  { systemType, config, excludeSystemId = null } = {},
) => {
  if (!MODBUS_POINT_SYSTEM_TYPE_SET.has(systemType)) return [];
  const next = collectModbusSystemPointKeys(parseJsonish(config));
  if (next.size === 0) return [];
  const conflicts = [];
  for (const system of snapshot.systems) {
    if (!MODBUS_POINT_SYSTEM_TYPE_SET.has(system.systemType)) continue;
    if (excludeSystemId != null && system.id === Number(excludeSystemId)) continue;
    for (const key of collectModbusSystemPointKeys(system.config)) {
      if (next.has(key)) {
        conflicts.push({ key, systemId: system.id, systemType: system.systemType });
      }
    }
  }
  return conflicts;
};

/**
 * 某 Feature 目前的 usedDevices（台，或點數模組的點）。
 * @param {object} snapshot
 * @param {string} featureKey
 * @param {{ excludeDeviceIds?: number[], excludeSystemId?: number|null }} [opts]
 */
const usedUnitsFor = (snapshot, featureKey, opts = {}) => {
  if (featureKey === "multimedia") return snapshot.multimediaSeats || 0;
  if (featureKey === "roll_call") {
    return usedRollCallDeviceIds(snapshot, opts).size;
  }
  if (featureKey === "environment" || featureKey === "energy") {
    return usedSensorPoints(snapshot, featureKey, opts);
  }
  if (MODBUS_POINT_SYSTEM_TYPE_SET.has(featureKey)) {
    return usedSystemUnits(snapshot, featureKey, opts);
  }
  return devicesOf(snapshot, opts.excludeDeviceIds).filter(
    (d) => d.feature === featureKey,
  ).length;
};

/**
 * 各 Feature 的 usage 與共用點數池用量（同一份快照）。
 * `usage[key]`：`{ usedDevices, usedPoints? }`（點數模組的 usedDevices 為該模組佔用的點；僅 elevator 有 usedPoints）。
 * @returns {Promise<{ usage: object, poolUsedPoints: number }>}
 */
const getUsageSummary = async (featureKeys) => {
  const keys = Array.isArray(featureKeys)
    ? featureKeys.map(normalizeFeatureKey).filter(Boolean)
    : [];
  const parts = [...DEFAULT_SNAPSHOT_PARTS];
  if (keys.includes("multimedia")) parts.push(SNAPSHOT_PARTS.multimedia);
  const snapshot = await loadUsageSnapshot({ parts });

  const usage = {};
  for (const key of keys) {
    const entry = { usedDevices: usedUnitsFor(snapshot, key) };
    if (key === "elevator") {
      entry.usedPoints = usedSystemUnits(snapshot, "elevator");
    }
    usage[key] = entry;
  }
  return { usage, poolUsedPoints: usedPoolPoints(snapshot) };
};

module.exports = {
  SNAPSHOT_PARTS,
  normalizeFeatureKey,
  parseJsonish,
  resolveQuotaFeature,
  countEnabledSensorPoints,
  countSystemUnits,
  loadUsageSnapshot,
  usedUnitsFor,
  usedSensorPoints,
  usedRollCallDeviceIds,
  usedSystemUnits,
  usedPoolPoints,
  findBoundPointConflicts,
  getUsageSummary,
};
