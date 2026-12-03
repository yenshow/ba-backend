/**
 * 人流／時段簽到門禁機「一機一地點名單範圍」排他（純邏輯＋DB 檢查）
 * 同地點可同時綁 people_counting + roll_call；跨地點重複 → 400
 * LOCATION_ROSTER_DEVICE_EXCLUSIVITY=false 時略過（測試混用）
 */
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const { deviceIdsFromApiSystemConfig } = require("./locationShared");
const { location: locationConfig } = require("../../config");

function normalizeDeviceIdList(ids) {
  return [
    ...new Set(
      (Array.isArray(ids) ? ids : [])
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ];
}

/**
 * 從已落地 system_config（snake）取出計入排他的門禁機 ID
 * people_counting 僅 data_source=access_control 的進／出設備
 */
function rosterDeviceIdsFromStoredConfig(systemType, config) {
  const cfg = config && typeof config === "object" ? config : {};
  if (systemType === "roll_call") {
    return normalizeDeviceIdList(cfg.device_ids);
  }
  if (systemType === "people_counting") {
    if (String(cfg.data_source || "").trim() !== "access_control") return [];
    return normalizeDeviceIdList([
      ...(Array.isArray(cfg.entry_device_ids) ? cfg.entry_device_ids : []),
      ...(Array.isArray(cfg.exit_device_ids) ? cfg.exit_device_ids : []),
    ]);
  }
  return [];
}

/**
 * 從 API location.systems（camel）取出該地點將寫入的門禁機 ID
 */
function rosterDeviceIdsFromApiSystems(systems) {
  const list = Array.isArray(systems) ? systems : [];
  const out = [];
  for (const system of list) {
    const systemType = system?.systemType || system?.system_type;
    const config = system?.config;
    if (!systemType || !config || typeof config !== "object") continue;
    if (systemType === "roll_call") {
      out.push(...deviceIdsFromApiSystemConfig(config));
      continue;
    }
    if (systemType === "people_counting") {
      const src = String(config.dataSource || config.data_source || "").trim();
      if (src !== "access_control") continue;
      out.push(
        ...(Array.isArray(config.entryDeviceIds) ? config.entryDeviceIds : []),
        ...(Array.isArray(config.exitDeviceIds) ? config.exitDeviceIds : []),
        ...(Array.isArray(config.entry_device_ids) ? config.entry_device_ids : []),
        ...(Array.isArray(config.exit_device_ids) ? config.exit_device_ids : []),
      );
    }
  }
  return normalizeDeviceIdList(out);
}

function conflictMessage(locationName) {
  return `門禁設備已綁定「${locationName}」，一台門禁機僅能屬於一個名單管理範圍`;
}

/**
 * @param {Iterable<number>} ownDeviceIds
 * @param {Array<{location_id:number, location_name:string, system_type:string, system_config:object}>} rows
 * @param {{ ignoreLocationIds?: Iterable<number> }} [options]
 * @returns {{ locationId: number, locationName: string, deviceId: number } | null}
 */
function findAccessControlDeviceConflict(ownDeviceIds, rows, options = {}) {
  const own = new Set(normalizeDeviceIdList([...ownDeviceIds]));
  if (!own.size) return null;
  const ignore = new Set(
    normalizeDeviceIdList([...(options.ignoreLocationIds || [])]),
  );
  for (const row of rows || []) {
    const locationId = Number(row.location_id);
    if (ignore.has(locationId)) continue;
    const ids = rosterDeviceIdsFromStoredConfig(
      row.system_type,
      row.system_config,
    );
    for (const id of ids) {
      if (own.has(id)) {
        return {
          locationId,
          locationName: row.location_name,
          deviceId: id,
        };
      }
    }
  }
  return null;
}

async function loadAccessControlRosterRows(query) {
  return query(
    `SELECT l.id AS location_id, l.name AS location_name, ls.system_type, ls.system_config
     FROM active_location_systems ls
     JOIN active_locations l ON l.id = ls.location_id
     WHERE ls.system_type IN ('people_counting', 'roll_call')`,
  );
}

/**
 * 單地點寫入前排他（可 lock；可忽略同批其他地點 id）
 * @param {*} query
 * @param {number} locationId
 * @param {Iterable<number>} deviceIds
 * @param {boolean|{ lock?: boolean, ignoreLocationIds?: Iterable<number> }} [lockOrOptions]
 */
async function assertAccessControlDevicesExclusiveToLocation(
  query,
  locationId,
  deviceIds,
  lockOrOptions = false,
) {
  if (!locationConfig.rosterDeviceExclusivity) return;
  const options =
    lockOrOptions && typeof lockOrOptions === "object"
      ? lockOrOptions
      : { lock: Boolean(lockOrOptions) };
  const own = normalizeDeviceIdList([...(deviceIds || [])]);
  if (!own.length) return;

  if (options.lock) {
    for (const id of [...own].sort((a, b) => a - b)) {
      await query("SELECT pg_advisory_xact_lock(92017303, $1)", [id]);
    }
  }

  const rows = await loadAccessControlRosterRows(query);
  const ignore = new Set([
    ...normalizeDeviceIdList([...(options.ignoreLocationIds || [])]),
    Number(locationId),
  ]);
  const conflict = findAccessControlDeviceConflict(own, rows, {
    ignoreLocationIds: ignore,
  });
  if (conflict) {
    throwApiError(
      C.PEOPLE_COUNTING_VALIDATION_FAILED,
      conflictMessage(conflict.locationName),
    );
  }
}

/**
 * 區域批次寫入前：以 payload 最終意圖檢查同批＋對 DB（忽略同批已有 id 的地點）
 * 避免「同交易先寫 A 再寫 B」時誤判舊綁定
 * @param {*} query
 * @param {Array<{ id?: number|string, systems?: object[] }>} locations
 */
async function assertPayloadAccessControlDeviceExclusivity(query, locations) {
  if (!locationConfig.rosterDeviceExclusivity) return;
  const intended = [];
  const ignoreLocationIds = [];
  for (const location of locations || []) {
    const rawId = location?.id;
    const parsedId =
      rawId != null && !String(rawId).startsWith("temp-")
        ? Number(rawId)
        : null;
    const locationId =
      Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : null;
    // 同批 payload 內地點（含 systems:[] 釋放設備）皆忽略舊 DB 綁定
    if (locationId != null) ignoreLocationIds.push(locationId);

    const devices = rosterDeviceIdsFromApiSystems(location?.systems);
    if (!devices.length) continue;
    intended.push({
      locationId,
      name: String(location?.name || "").trim() || "（未命名地點）",
      devices,
    });
  }
  if (!intended.length) return;

  const deviceOwner = new Map();
  for (const item of intended) {
    for (const deviceId of item.devices) {
      const prev = deviceOwner.get(deviceId);
      if (prev) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          `門禁設備不可同時綁定「${prev.name}」與「${item.name}」`,
        );
      }
      deviceOwner.set(deviceId, item);
    }
  }

  const allDevices = [...deviceOwner.keys()].sort((a, b) => a - b);
  for (const id of allDevices) {
    await query("SELECT pg_advisory_xact_lock(92017303, $1)", [id]);
  }

  const rows = await loadAccessControlRosterRows(query);
  for (const item of intended) {
    const conflict = findAccessControlDeviceConflict(item.devices, rows, {
      ignoreLocationIds,
    });
    if (conflict) {
      throwApiError(
        C.PEOPLE_COUNTING_VALIDATION_FAILED,
        conflictMessage(conflict.locationName),
      );
    }
  }
}

module.exports = {
  normalizeDeviceIdList,
  rosterDeviceIdsFromStoredConfig,
  rosterDeviceIdsFromApiSystems,
  findAccessControlDeviceConflict,
  assertAccessControlDevicesExclusiveToLocation,
  assertPayloadAccessControlDeviceExclusivity,
};
