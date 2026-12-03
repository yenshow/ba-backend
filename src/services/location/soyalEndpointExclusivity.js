/**
 * 701 門點排他：同一主機＋Area＋站＋門不可跨地點重複綁進出。
 * LOCATION_ROSTER_DEVICE_EXCLUSIVITY=false 時略過（測試混用）
 */
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const {
  listEnabledSoyalEndpoints,
  soyalEndpointKey,
} = require("../accessControl/soyal/soyalMappingUtils");
const { location: locationConfig } = require("../../config");

const endpointsFromStoredConfig = (systemType, config) => {
  if (systemType !== "people_counting") return [];
  return listEnabledSoyalEndpoints(config);
};

const endpointsFromApiConfig = (config) => {
  const src = String(config?.dataSource || config?.data_source || "").trim();
  if (src !== "soyal") return [];
  return listEnabledSoyalEndpoints({
    data_source: "soyal",
    ...config,
    entry_soyal_device_id:
      config.entrySoyalDeviceId ?? config.entry_soyal_device_id,
    exit_soyal_device_id:
      config.exitSoyalDeviceId ?? config.exit_soyal_device_id,
    entry_soyal_area: config.entrySoyalArea ?? config.entry_soyal_area,
    entry_soyal_node: config.entrySoyalNode ?? config.entry_soyal_node,
    entry_soyal_door: config.entrySoyalDoor ?? config.entry_soyal_door,
    entry_soyal_io_bank: config.entrySoyalIoBank ?? config.entry_soyal_io_bank,
    exit_soyal_area: config.exitSoyalArea ?? config.exit_soyal_area,
    exit_soyal_node: config.exitSoyalNode ?? config.exit_soyal_node,
    exit_soyal_door: config.exitSoyalDoor ?? config.exit_soyal_door,
    exit_soyal_io_bank: config.exitSoyalIoBank ?? config.exit_soyal_io_bank,
  });
};

const conflictMessage = (locationName) =>
  `701 門點已綁定「${locationName}」，同一主機／Area／站號／門不可重複使用`;

async function loadSoyalPeopleCountingRows(query) {
  return query(
    `SELECT l.id AS location_id, l.name AS location_name, ls.system_type, ls.system_config
     FROM active_location_systems ls
     JOIN active_locations l ON l.id = ls.location_id
     WHERE ls.system_type = 'people_counting'`,
  );
}

function findSoyalEndpointConflict(ownEndpoints, rows, { ignoreLocationIds } = {}) {
  const ownKeys = new Set(
    (ownEndpoints || []).map((e) => soyalEndpointKey(e)).filter(Boolean),
  );
  if (!ownKeys.size) return null;
  const ignore = new Set(
    [...(ignoreLocationIds || [])]
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  );
  for (const row of rows || []) {
    const locationId = Number(row.location_id);
    if (ignore.has(locationId)) continue;
    const eps = endpointsFromStoredConfig(row.system_type, row.system_config);
    for (const ep of eps) {
      const key = soyalEndpointKey(ep);
      if (ownKeys.has(key)) {
        return {
          locationId,
          locationName: row.location_name,
          key,
        };
      }
    }
  }
  return null;
}

async function assertSoyalEndpointsExclusiveToLocation(
  query,
  locationId,
  endpoints,
  options = {},
) {
  if (!locationConfig.rosterDeviceExclusivity) return;
  const own = Array.isArray(endpoints) ? endpoints : [];
  if (!own.length) return;

  const rows = await loadSoyalPeopleCountingRows(query);
  const ignore = new Set([
    ...((options.ignoreLocationIds || []).map(Number)),
    Number(locationId),
  ]);
  const conflict = findSoyalEndpointConflict(own, rows, {
    ignoreLocationIds: ignore,
  });
  if (conflict) {
    throwApiError(
      C.PEOPLE_COUNTING_VALIDATION_FAILED,
      conflictMessage(conflict.locationName),
    );
  }
}

async function assertPayloadSoyalEndpointExclusivity(query, locations) {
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
    if (locationId != null) ignoreLocationIds.push(locationId);

    const systems = Array.isArray(location?.systems) ? location.systems : [];
    const eps = [];
    for (const system of systems) {
      const systemType = system?.systemType || system?.system_type;
      if (systemType !== "people_counting") continue;
      eps.push(...endpointsFromApiConfig(system?.config || {}));
    }
    if (!eps.length) continue;
    intended.push({
      locationId,
      name: String(location?.name || "").trim() || "（未命名地點）",
      endpoints: eps,
    });
  }
  if (!intended.length) return;

  const keyOwner = new Map();
  for (const item of intended) {
    for (const ep of item.endpoints) {
      const key = soyalEndpointKey(ep);
      const prev = keyOwner.get(key);
      if (prev) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          `701 門點不可同時綁定「${prev.name}」與「${item.name}」`,
        );
      }
      keyOwner.set(key, item);
    }
  }

  const rows = await loadSoyalPeopleCountingRows(query);
  for (const item of intended) {
    const conflict = findSoyalEndpointConflict(item.endpoints, rows, {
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
  endpointsFromStoredConfig,
  endpointsFromApiConfig,
  findSoyalEndpointConflict,
  assertSoyalEndpointsExclusiveToLocation,
  assertPayloadSoyalEndpointExclusivity,
};
