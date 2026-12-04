const db = require("../../database/db");
const licenseQuotaService = require("../license/licenseQuotaService");
const logger = require("../../utils/logger");
const C = require("../../utils/apiErrorCodes");
const { throwApiError, rethrowIfApiError } = require("../../utils/apiErrors");
const shared = require("./locationShared");

const {
  validateName,
  assertValidSystemType,
  assignFlatSystemDeviceFields,
  assignFlatControllerFields,
  deviceIdsFromApiSystemConfig,
  deviceIdsFromDbSystemConfig,
  stripLegacyModbusDeviceId,
  deleteLocationIfNoSystemsRemain,
} = shared;

const locationLogger = logger.createLogger("locationSystemOps");
const {
  validateVehicleAccessConfig,
  parseConfig,
  applyVehicleAccessEpochOnSave,
} = require("../vehicleAccess/vehicleAccessConfig");
const {
  validatePeopleCountingSystemConfig,
} = require("../peopleCounting/peopleCountingValidation");
const { assertCamerasHaveCategory } = require("../devices/deviceCategoryGuard");
const {
  CAMERA_CATEGORY_PEOPLE_COUNTING,
} = require("../../constants/cameraModelCategories");
const {
  parseOptionalEventCameraDeviceId,
  parseOptionalEventCameraNvrTrackId,
} = require("../peopleCounting/peopleCountingConfig");
const { vehicleAccess: yscpVehicleFeature } = require("../../utils/yscpSystemFeature");
const {
  ensureIntArray,
  resolveSecurityDataSource,
} = require("./locationShared");
const {
  collectConfiguredBitPointsFromSystemConfig,
} = require("../devices/modbusDiDoConfig");
const { assertAddressInIoModules } = require("../devices/modbusIoModules");
const {
  parseConfig: parseDeviceConfig,
} = require("../../utils/deviceHelpers");

const IO_MODULE_ADDRESS_SYSTEM_TYPES = new Set([
  "lighting",
  "hvac",
  "drainage",
  "power",
  "fire",
  "emergency_rescue",
  "air_circulation",
  "smoke_alarm",
  "security",
]);

/**
 * 若綁定 controller 有明確 ioModules，校驗 bit address 落在區間內
 */
async function assertIoModuleAddresses(query, systemType, systemConfig) {
  if (!IO_MODULE_ADDRESS_SYSTEM_TYPES.has(systemType)) return;
  const bits = collectConfiguredBitPointsFromSystemConfig(systemConfig);
  if (!bits.length) return;

  const deviceIds = [
    ...new Set(
      bits
        .map((b) => Number(b.deviceId))
        .filter((id) => Number.isFinite(id) && id > 0),
    ),
  ];
  if (deviceIds.length === 0) return;

  const rows = await query(
    `SELECT id, config FROM active_devices WHERE id = ANY($1::int[])`,
    [deviceIds],
  );
  const byId = new Map();
  for (const row of rows || []) {
    byId.set(Number(row.id), parseDeviceConfig(row.config) || {});
  }

  for (const bit of bits) {
    const cfg = byId.get(Number(bit.deviceId));
    if (!cfg) continue;
    const check = assertAddressInIoModules(cfg, bit.address);
    if (!check.ok) {
      throwApiError(C.VALIDATION_REQUIRED, check.message);
    }
  }
}

async function loadLocationContextForValidation(query, locationId) {
  const rows = await query(
    "SELECT name, zone_id FROM active_locations WHERE id = $1",
    [locationId],
  );
  if (rows.length === 0) return null;
  return { name: rows[0].name, zoneId: rows[0].zone_id };
}

const {
  assertAccessControlDevicesExclusiveToLocation,
  assertPayloadAccessControlDeviceExclusivity,
  rosterDeviceIdsFromStoredConfig,
} = require("./accessControlDeviceExclusivity");
const {
  assertSoyalEndpointsExclusiveToLocation,
  assertPayloadSoyalEndpointExclusivity,
  endpointsFromStoredConfig: soyalEndpointsFromStoredConfig,
} = require("./soyalEndpointExclusivity");

async function validatePeopleCountingSystemIfNeeded(
  query,
  systemType,
  systemConfig,
  locationId,
  isUpdate,
  options = {},
) {
  if (systemType !== "people_counting") return;
  const ctx = await loadLocationContextForValidation(query, locationId);
  if (!ctx) return;
  validatePeopleCountingSystemConfig(systemConfig, {
    name: ctx.name,
    zoneId: ctx.zoneId,
    isUpdate,
  });
  if (systemConfig.data_source === "access_control") {
    const bindings = [
      {
        label: "入口",
        deviceId: systemConfig.entry_event_camera_device_id,
        trackId: systemConfig.entry_event_camera_nvr_track_id,
      },
      {
        label: "出口",
        deviceId: systemConfig.exit_event_camera_device_id,
        trackId: systemConfig.exit_event_camera_nvr_track_id,
      },
    ];
    const deviceIds = [...new Set(bindings.map(({ deviceId }) => deviceId)
      .filter((deviceId) => deviceId != null))];
    const rows = deviceIds.length
      ? await query("SELECT id, config FROM active_devices WHERE id = ANY($1::int[])", [deviceIds])
      : [];
    const nvrIds = new Set(rows
      .filter(({ config }) => parseDeviceConfig(config)?.is_nvr === true)
      .map(({ id }) => Number(id)));
    for (const { label, deviceId, trackId } of bindings) {
      if (nvrIds.has(deviceId) && trackId == null) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          `請選擇${label}調閱的 NVR 通道`,
        );
      }
      if (!nvrIds.has(deviceId) && trackId != null) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          `${label}調閱的 NVR 通道須搭配 NVR 設備`,
        );
      }
    }
    const accessDeviceIds = rosterDeviceIdsFromStoredConfig(
      "people_counting",
      systemConfig,
    );
    await assertAccessControlDevicesExist(
      query,
      accessDeviceIds,
      "人流統計只能綁定門禁機",
    );
    if (!options.skipAccessControlDeviceExclusivity) {
      await assertAccessControlDevicesExclusiveToLocation(
        query,
        locationId,
        accessDeviceIds,
        { lock: true },
      );
    }
  }
  if (String(systemConfig?.data_source || "").trim() === "soyal") {
    const endpoints = soyalEndpointsFromStoredConfig(
      "people_counting",
      systemConfig,
    );
    if (!options.skipSoyalEndpointExclusivity) {
      await assertSoyalEndpointsExclusiveToLocation(
        query,
        locationId,
        endpoints,
      );
    }
  }
  if (String(systemConfig?.data_source || "").trim() !== "isapi_camera") return;
  await assertCamerasHaveCategory(
    query,
    [
      ...(Array.isArray(systemConfig.camera_device_ids)
        ? systemConfig.camera_device_ids
        : []),
      ...(Array.isArray(systemConfig.entry_camera_device_ids)
        ? systemConfig.entry_camera_device_ids
        : []),
      ...(Array.isArray(systemConfig.exit_camera_device_ids)
        ? systemConfig.exit_camera_device_ids
        : []),
    ],
    CAMERA_CATEGORY_PEOPLE_COUNTING,
    C.PEOPLE_COUNTING_VALIDATION_FAILED,
    "人流地點僅可綁定型號分類為門禁管理的攝影機",
  );
}

function peopleCountingRowConfigToMergeInput(raw) {
  if (!raw || typeof raw !== "object") return {};
  const c =
    typeof raw === "string"
      ? (() => {
          try {
            return JSON.parse(raw);
          } catch {
            return {};
          }
        })()
      : raw;
  return {
    personGroupIds: c.person_group_ids,
    entryDoorIds: c.entry_door_ids,
    exitDoorIds: c.exit_door_ids,
    dataSource: c.data_source,
    entryDeviceIds: c.entry_device_ids,
    exitDeviceIds: c.exit_device_ids,
    cameraDeviceIds: Array.isArray(c.camera_device_ids)
      ? c.camera_device_ids
      : [],
    entryCameraDeviceIds: Array.isArray(c.entry_camera_device_ids)
      ? c.entry_camera_device_ids
      : [],
    exitCameraDeviceIds: Array.isArray(c.exit_camera_device_ids)
      ? c.exit_camera_device_ids
      : [],
    cameraChannelId: c.camera_channel_id,
    preferRegion: c.prefer_region,
    cameraMode: c.camera_mode,
    statsResetAt: c.stats_reset_at ?? c.statsResetAt,
    logDisplayColumns: c.log_display_columns,
    dashboardLayout: c.dashboard_layout,
    statLabels: c.stat_labels,
    faceSimilarityThreshold: c.face_similarity_threshold,
    entryEventCameraDeviceId: parseOptionalEventCameraDeviceId(
      c.entry_event_camera_device_id,
    ),
    entryEventCameraNvrTrackId: parseOptionalEventCameraNvrTrackId(
      c.entry_event_camera_nvr_track_id,
    ),
    exitEventCameraDeviceId: parseOptionalEventCameraDeviceId(
      c.exit_event_camera_device_id,
    ),
    exitEventCameraNvrTrackId: parseOptionalEventCameraNvrTrackId(
      c.exit_event_camera_nvr_track_id,
    ),
    ...(() => {
      const {
        toApiSoyalBindings,
      } = require("../accessControl/soyal/soyalMappingUtils");
      return toApiSoyalBindings(c);
    })(),
  };
}

/**
 * 僅以 incoming 已定義的鍵覆寫（undefined 表示未傳，保留 baseline）
 */
function shallowMergePeopleCountingConfig(baseline, incoming) {
  const out = { ...baseline };
  if (!incoming || typeof incoming !== "object") return out;
  for (const k of Object.keys(incoming)) {
    if (incoming[k] !== undefined) out[k] = incoming[k];
  }
  for (const role of ["entry", "exit"]) {
    const deviceKey = `${role}EventCameraDeviceId`;
    const trackKey = `${role}EventCameraNvrTrackId`;
    if (
      incoming[deviceKey] !== undefined &&
      parseOptionalEventCameraDeviceId(incoming[deviceKey]) !== baseline[deviceKey] &&
      incoming[trackKey] === undefined
    ) {
      out[trackKey] = null;
    }
  }
  return out;
}

/** @returns {{ stat_labels?: object }} */
function pickStoredStatLabels(config, systemType) {
  const { toStoredStatLabelsFromApi } = require("../entryExit/statLabels");
  try {
    const statLabels = toStoredStatLabelsFromApi(config, systemType);
    return statLabels ? { stat_labels: statLabels } : {};
  } catch (e) {
    if (e?.code === "STAT_LABELS_TOO_LONG") {
      throwApiError(C.VALIDATION_REQUIRED, e.message);
    }
    throw e;
  }
}

function buildSystemConfig(systemType, config) {
  switch (systemType) {
    case "environment": {
      const deviceIds = deviceIdsFromApiSystemConfig(config);
      return {
        device_ids: deviceIds,
        parameters: config.parameters || [],
      };
    }

    case "lighting":
      return {
        device_ids: deviceIdsFromApiSystemConfig(config),
        location_x: config.location?.x || 50.0,
        location_y: config.location?.y || 50.0,
        modbus_config: stripLegacyModbusDeviceId(config.modbus) || {},
      };

    case "hvac":
      return {
        device_ids: deviceIdsFromApiSystemConfig(config),
        location_x: config.location?.x || 50.0,
        location_y: config.location?.y || 50.0,
        modbus_config: stripLegacyModbusDeviceId(config.modbus) || {},
        status_points: config.statusPoints || {},
      };

    case "air_circulation":
      return {
        device_ids: deviceIdsFromApiSystemConfig(config),
        location_x: config.location?.x || 50.0,
        location_y: config.location?.y || 50.0,
        modbus_config: stripLegacyModbusDeviceId(config.modbus) || {},
        equipment_kind: config.equipmentKind || "pump",
        view_category:
          config.viewCategory === undefined || config.viewCategory === null
            ? "air_circulation"
            : config.viewCategory,
        status_points: config.statusPoints || {},
      };

    case "drainage":
      return {
        device_ids: deviceIdsFromApiSystemConfig(config),
        location_x: config.location?.x || 50.0,
        location_y: config.location?.y || 50.0,
        modbus_config: stripLegacyModbusDeviceId(config.modbus) || {},
        equipment_kind: config.equipmentKind || "pump",
        view_category:
          config.viewCategory === undefined || config.viewCategory === null
            ? "drainage"
            : config.viewCategory,
        status_points: config.statusPoints || {},
      };

    case "power":
      return {
        device_ids: deviceIdsFromApiSystemConfig(config),
        location_x: config.location?.x || 50.0,
        location_y: config.location?.y || 50.0,
        modbus_config: stripLegacyModbusDeviceId(config.modbus) || {},
        equipment_kind: config.equipmentKind || "generator",
        view_category:
          config.viewCategory === undefined || config.viewCategory === null
            ? "generator"
            : config.viewCategory,
        status_points: config.statusPoints || {},
      };

    case "fire":
      return {
        device_ids: deviceIdsFromApiSystemConfig(config),
        location_x: config.location?.x || 50.0,
        location_y: config.location?.y || 50.0,
        modbus_config: stripLegacyModbusDeviceId(config.modbus) || {},
        equipment_kind: config.equipmentKind || "pump",
        view_category:
          config.viewCategory === undefined || config.viewCategory === null
            ? "sprinkler"
            : config.viewCategory,
        status_points: config.statusPoints || {},
      };

    case "emergency_rescue":
      return {
        device_ids: deviceIdsFromApiSystemConfig(config),
        location_x: config.location?.x || 50.0,
        location_y: config.location?.y || 50.0,
        modbus_config: stripLegacyModbusDeviceId(config.modbus) || {},
        equipment_kind: config.equipmentKind || "pump",
        view_category:
          config.viewCategory === undefined || config.viewCategory === null
            ? "sos"
            : config.viewCategory,
        status_points: config.statusPoints || {},
      };

    case "smoke_alarm":
      return {
        device_ids: deviceIdsFromApiSystemConfig(config),
        location_x: config.location?.x || 50.0,
        location_y: config.location?.y || 50.0,
        modbus_config: stripLegacyModbusDeviceId(config.modbus) || {},
        equipment_kind: config.equipmentKind || "detector",
        view_category:
          config.viewCategory === undefined || config.viewCategory === null
            ? "smoke"
            : config.viewCategory,
        status_points: config.statusPoints || {},
      };

    case "security": {
      const rawSource = String(config.dataSource || "").trim();
      const explicitSource =
        rawSource === "di" ||
        rawSource === "access_control" ||
        rawSource === "both"
          ? rawSource
          : null;
      const usesDi =
        !explicitSource ||
        explicitSource === "di" ||
        explicitSource === "both";
      const usesAccess =
        !explicitSource ||
        explicitSource === "access_control" ||
        explicitSource === "both";
      const deviceIds = usesDi ? deviceIdsFromApiSystemConfig(config) : [];
      const accessDeviceIds = usesAccess
        ? Array.isArray(config.accessDeviceIds)
          ? config.accessDeviceIds.map(Number).filter((n) => n > 0)
          : []
        : [];
      const hasDi =
        usesDi &&
        (deviceIds.length > 0 ||
          (config.modbus &&
            Array.isArray(config.modbus.points) &&
            config.modbus.points.length > 0) ||
          (config.statusPoints && Object.keys(config.statusPoints).length > 0));
      if (usesDi && !hasDi) {
        throwApiError(C.VALIDATION_REQUIRED, "保全 DI 資料來源須綁定控制器與位址");
      }
      if (usesAccess && accessDeviceIds.length === 0) {
        throwApiError(
          C.VALIDATION_REQUIRED,
          "保全門禁／讀卡資料來源須至少選擇一台設備",
        );
      }
      if (!hasDi && accessDeviceIds.length === 0) {
        throwApiError(
          C.VALIDATION_REQUIRED,
          "保全地點須綁定 DI（控制器）或至少一台門禁機／讀卡機",
        );
      }
      const {
        normalizeArmingConfig,
      } = require("../security/securityScheduleService");
      const arming = normalizeArmingConfig(config);
      return {
        device_ids: deviceIds,
        location_x: config.location?.x || 50.0,
        location_y: config.location?.y || 50.0,
        modbus_config: usesDi
          ? stripLegacyModbusDeviceId(config.modbus) || {}
          : {},
        equipment_kind: config.equipmentKind || "sensor",
        view_category:
          config.viewCategory === undefined || config.viewCategory === null
            ? "perimeter"
            : config.viewCategory,
        status_points: usesDi ? config.statusPoints || {} : {},
        access_device_ids: accessDeviceIds,
        data_source: resolveSecurityDataSource(explicitSource, {
          hasDi,
          hasAccess: accessDeviceIds.length > 0,
        }),
        arming_mode: arming.armingMode,
        entry_delay_sec: arming.entryDelaySec,
        exit_delay_sec: arming.exitDelaySec,
        access_alert_resolve_sec: arming.accessAlertResolveSec,
      };
    }

    case "roll_call": {
      const ids = deviceIdsFromApiSystemConfig(config);
      if (ids.length === 0) {
        throwApiError(
          C.VALIDATION_REQUIRED,
          "時段簽到地點必須綁定至少一台門禁機",
        );
      }
      return {
        device_ids: ids,
        ...pickStoredStatLabels(config, "roll_call"),
      };
    }

    case "people_counting": {
      const {
        normalizeLogDisplayColumns,
        toStoredLogDisplayColumns,
      } = require("../peopleCounting/logDisplayColumns");
      const {
        parsePeopleCountingConfigFields,
        CAMERA_MODE,
        DATA_SOURCE,
        normalizeDashboardLayout,
        normalizePeopleCountingDataSource,
      } = require("../peopleCounting/peopleCountingConfig");
      const resetFields = parsePeopleCountingConfigFields(config);
      const isFace = resetFields.cameraMode === CAMERA_MODE.FACE_RECOGNITION;
      const dataSource = normalizePeopleCountingDataSource(config.dataSource);
      const isAccessControl = dataSource === DATA_SOURCE.ACCESS_CONTROL;
      const isYscp = dataSource === DATA_SOURCE.YSCP;
      const entryEventCam = parseOptionalEventCameraDeviceId(
        config.entryEventCameraDeviceId,
      );
      const exitEventCam = parseOptionalEventCameraDeviceId(
        config.exitEventCameraDeviceId,
      );
      const {
        toStoredSoyalBindings,
      } = require("../accessControl/soyal/soyalMappingUtils");
      const soyalBindings = toStoredSoyalBindings({ ...config, dataSource });
      return {
        person_group_ids: config.personGroupIds || [],
        // 非對應來源清空，避免殘留 ID 誤觸跨地點排他
        entry_door_ids: isYscp ? ensureIntArray(config.entryDoorIds) : [],
        exit_door_ids: isYscp ? ensureIntArray(config.exitDoorIds) : [],
        data_source: dataSource,
        entry_device_ids: isAccessControl
          ? ensureIntArray(config.entryDeviceIds)
          : [],
        exit_device_ids: isAccessControl
          ? ensureIntArray(config.exitDeviceIds)
          : [],
        camera_device_ids:
          dataSource === "isapi_camera" && !isFace
            ? resetFields.cameraDeviceIds
            : [],
        entry_camera_device_ids:
          dataSource === "isapi_camera" && isFace
            ? resetFields.entryCameraDeviceIds
            : [],
        exit_camera_device_ids:
          dataSource === "isapi_camera" && isFace
            ? resetFields.exitCameraDeviceIds
            : [],
        camera_channel_id: 1,
        prefer_region: config.preferRegion ?? false,
        camera_mode: resetFields.cameraMode,
        log_display_columns: (() => {
          const cols = toStoredLogDisplayColumns(
            normalizeLogDisplayColumns(config.logDisplayColumns),
          );
          return cols.length > 0 ? cols : undefined;
        })(),
        dashboard_layout: normalizeDashboardLayout(
          config.dashboardLayout ?? config.dashboard_layout,
        ),
        stats_reset_at: resetFields.statsResetAt ?? config.statsResetAt ?? undefined,
        ...(isFace
          ? { face_similarity_threshold: resetFields.faceSimilarityThreshold }
          : {}),
        ...(isAccessControl && {
          entry_event_camera_device_id: entryEventCam,
          exit_event_camera_device_id: exitEventCam,
          entry_event_camera_nvr_track_id: parseOptionalEventCameraNvrTrackId(
            config.entryEventCameraNvrTrackId,
          ),
          exit_event_camera_nvr_track_id: parseOptionalEventCameraNvrTrackId(
            config.exitEventCameraNvrTrackId,
          ),
        }),
        ...soyalBindings,
        ...pickStoredStatLabels(config, "people_counting"),
      };
    }

    case "elevator": {
      const {
        validateElevatorLocationConfig,
        toStoredConfig,
      } = require("../elevator/elevatorFloorModel");
      const validated = validateElevatorLocationConfig(config);
      return toStoredConfig(validated);
    }

    case "vehicle_access": {
      const {
        normalizeLogDisplayColumns,
        toStoredLogDisplayColumns,
      } = require("../vehicleAccess/logDisplayColumns");
      const entryCam = Array.isArray(config.entryCameraDeviceIds)
        ? config.entryCameraDeviceIds
            .map((id) => Number(id))
            .filter((n) => Number.isFinite(n) && n > 0)
        : [];
      const exitCam = Array.isArray(config.exitCameraDeviceIds)
        ? config.exitCameraDeviceIds
            .map((id) => Number(id))
            .filter((n) => Number.isFinite(n) && n > 0)
        : [];
      const ch =
        config.cameraChannelId != null &&
        Number.isFinite(Number(config.cameraChannelId))
          ? Math.trunc(Number(config.cameraChannelId))
          : 1;
      const vehicleGroupIds = Array.isArray(config.vehicleGroupIds)
        ? config.vehicleGroupIds
            .map((id) => Number(id))
            .filter((n) => Number.isFinite(n) && n > 0)
        : [];
      const {
        normalizeOperationMode,
      } = require("../vehicleAccess/vehicleAccessConfig");
      return {
        data_source:
          config.dataSource === "isapi_camera" ? "isapi_camera" : "yscp",
        operation_mode: normalizeOperationMode(config.operationMode),
        stats_epoch_started_at: config.statsEpochStartedAt ?? undefined,
        stats_reset_at: config.statsResetAt ?? undefined,
        parking_capacity:
          config.parkingCapacity != null &&
          Number.isFinite(Number(config.parkingCapacity))
            ? Math.trunc(Number(config.parkingCapacity))
            : undefined,
        entry_lane_id: config.entryLaneId ?? null,
        exit_lane_id: config.exitLaneId ?? null,
        entry_camera_device_ids: entryCam,
        exit_camera_device_ids: exitCam,
        camera_channel_id: ch,
        vehicle_group_ids: vehicleGroupIds,
        log_display_columns: (() => {
          const cols = toStoredLogDisplayColumns(
            normalizeLogDisplayColumns(config.logDisplayColumns),
          );
          return cols.length > 0 ? cols : undefined;
        })(),
        ...pickStoredStatLabels(config, "vehicle_access"),
      };
    }

    case "intercom": {
      const raw =
        config.indoorDeviceId ??
        config.indoor_device_id ??
        config.deviceId ??
        null;
      const indoorDeviceId = Number(raw);
      if (!Number.isFinite(indoorDeviceId) || indoorDeviceId <= 0) {
        throwApiError(
          C.LOCATION_DEVICE_NOT_FOUND,
          "對講系統地點必須綁定一台室內機",
        );
      }
      const floor = String(config.floor ?? "").trim();
      if (!floor) {
        throwApiError(C.LOCATION_NAME_REQUIRED, "對講系統戶別必須指定樓層");
      }
      const manageRaw = config.manageDeviceId ?? config.manage_device_id ?? null;
      const manageDeviceId = Number(manageRaw);
      const hasManage = Number.isFinite(manageDeviceId) && manageDeviceId > 0;
      return {
        indoor_device_id: indoorDeviceId,
        floor,
        ...(hasManage ? { manage_device_id: manageDeviceId } : {}),
      };
    }

    default:
      return config || {};
  }
}

/** 地點 system_type → Feature Gate（委派 licenseQuotaService.assertFeatureLicensed） */
async function assertSystemLicensed(systemType) {
  await licenseQuotaService.assertFeatureLicensed(systemType);
}

async function validateIntercomConfig(query, systemConfig, { excludeSystemId = null } = {}) {
  const indoorDeviceId = Number(systemConfig?.indoor_device_id);
  if (!Number.isFinite(indoorDeviceId) || indoorDeviceId <= 0) {
    throwApiError(C.LOCATION_DEVICE_NOT_FOUND, "對講系統地點必須綁定一台室內機");
  }

  const deviceRows = await query(
    `SELECT id, type_code, config FROM active_devices WHERE id = $1`,
    [indoorDeviceId],
  );
  if (!deviceRows?.length) {
    throwApiError(C.LOCATION_DEVICE_NOT_FOUND, "綁定的室內機不存在");
  }
  const device = deviceRows[0];
  if (device.type_code !== "video_intercom") {
    throwApiError(
      C.LOCATION_DEVICE_NOT_CONTROLLER,
      "對講系統僅可綁定視訊對講室內機（video_intercom）",
    );
  }
  const cfg =
    typeof device.config === "string"
      ? (() => {
          try {
            return JSON.parse(device.config);
          } catch {
            return {};
          }
        })()
      : device.config || {};
  if (String(cfg.unitType || "").trim() !== "indoor") {
    throwApiError(
      C.LOCATION_DEVICE_NOT_CONTROLLER,
      "對講系統地點僅可綁定 unitType=indoor 的室內機",
    );
  }

  const dup = await query(
    `
    SELECT ls.id, ls.location_id
    FROM active_location_systems ls
    WHERE ls.system_type = 'intercom'
      AND (ls.system_config->>'indoor_device_id')::int = $1
      AND ($2::int IS NULL OR ls.id <> $2::int)
    LIMIT 1
    `,
    [indoorDeviceId, excludeSystemId != null ? Number(excludeSystemId) : null],
  );
  if (dup?.length) {
    throwApiError(
      C.LOCATION_DEVICE_NOT_CONTROLLER,
      "此室內機已綁定其他對講系統地點",
      { details: { locationId: dup[0].location_id, systemId: dup[0].id } },
    );
  }

  const manageDeviceId = Number(systemConfig?.manage_device_id);
  if (!Number.isFinite(manageDeviceId) || manageDeviceId <= 0) {
    return;
  }

  const manageRows = await query(
    `SELECT id, type_code, config FROM active_devices WHERE id = $1`,
    [manageDeviceId],
  );
  if (!manageRows?.length) {
    throwApiError(C.LOCATION_DEVICE_NOT_FOUND, "綁定的管理中心主機不存在");
  }
  const manageDevice = manageRows[0];
  if (manageDevice.type_code !== "video_intercom") {
    throwApiError(
      C.LOCATION_DEVICE_NOT_CONTROLLER,
      "管理中心主機必須為視訊對講設備（video_intercom）",
    );
  }
  const manageCfg =
    typeof manageDevice.config === "string"
      ? (() => {
          try {
            return JSON.parse(manageDevice.config);
          } catch {
            return {};
          }
        })()
      : manageDevice.config || {};
  if (String(manageCfg.unitType || "").trim() !== "manage") {
    throwApiError(
      C.LOCATION_DEVICE_NOT_CONTROLLER,
      "區域僅可綁定 unitType=manage 的管理中心主機",
    );
  }
}

async function assertAccessControlDevicesExist(
  query,
  deviceIds,
  typeMismatchMessage,
) {
  const ids = [
    ...new Set(
      (Array.isArray(deviceIds) ? deviceIds : [])
        .map((id) => Number(id))
        .filter((n) => Number.isFinite(n) && n > 0)
        .map((n) => Math.trunc(n)),
    ),
  ];
  if (ids.length === 0) return;
  const rows = await query(
    `SELECT id, type_code FROM active_devices WHERE id = ANY($1::int[])`,
    [ids],
  );
  const byId = new Map((rows || []).map((row) => [Number(row.id), row]));
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) {
      throwApiError(C.LOCATION_DEVICE_NOT_FOUND, `門禁機不存在：${id}`);
    }
    if (row.type_code !== "access_control") {
      throwApiError(C.VALIDATION_REQUIRED, typeMismatchMessage);
    }
  }
}

async function assertRollCallAccessDevices(query, deviceIds) {
  const ids = [
    ...new Set(
      (Array.isArray(deviceIds) ? deviceIds : [])
        .map((id) => Number(id))
        .filter((n) => Number.isFinite(n) && n > 0)
        .map((n) => Math.trunc(n)),
    ),
  ];
  if (ids.length === 0) {
    throwApiError(C.VALIDATION_REQUIRED, "時段簽到地點必須綁定至少一台門禁機");
  }
  await assertAccessControlDevicesExist(
    query,
    ids,
    "時段簽到只能綁定門禁機",
  );
}

/**
 * 建立系統（用於事務內部）
 */
async function createSystem(query, locationId, system, options = {}) {
  const { systemType, config = {} } = system;
  const skipExclusivity = options.skipAccessControlDeviceExclusivity === true;

  assertValidSystemType(systemType);

  const locations = await query("SELECT id FROM active_locations WHERE id = $1 FOR SHARE", [locationId]);
  if (!locations.length) throwApiError(C.LOCATION_NOT_FOUND, "地點不存在");

  let systemConfig = buildSystemConfig(systemType, config);

  if (
    systemType === "vehicle_access" &&
    yscpVehicleFeature.shouldSkipYscp(systemConfig.data_source)
  ) {
    throwApiError(
      C.VEHICLE_ACCESS_VALIDATION_FAILED,
      "YSCP 車輛資料源已關閉，請改用 ISAPI 車牌攝影機",
    );
  }

  if (systemType === "roll_call") {
    await assertRollCallAccessDevices(query, systemConfig.device_ids);
    if (!skipExclusivity) {
      await assertAccessControlDevicesExclusiveToLocation(
        query,
        locationId,
        systemConfig.device_ids,
        { lock: true },
      );
    }
  }

  if (systemType === "vehicle_access") {
    systemConfig = applyVehicleAccessEpochOnSave(systemConfig, null);
    await validateVehicleAccessConfig(systemConfig);
  }
  if (systemType === "intercom") {
    await validateIntercomConfig(query, systemConfig);
  }
  await validatePeopleCountingSystemIfNeeded(
    query,
    systemType,
    systemConfig,
    locationId,
    false,
    { skipAccessControlDeviceExclusivity: skipExclusivity },
  );
  await assertIoModuleAddresses(query, systemType, systemConfig);

  await assertSystemLicensed(systemType);
  await licenseQuotaService.assertSystemQuotaWithinLimit({
    query,
    systemType,
    nextConfig: systemConfig,
  });

  const result = await query(
    `INSERT INTO location_systems (location_id, system_type, system_config)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [locationId, systemType, JSON.stringify(systemConfig)],
  );

  if (systemType === "vehicle_access") {
    shared.refreshSubscribesForSystemType("vehicle_access", locationLogger);
    const vehiclePlateSyncService = require("../vehicleAccess/vehiclePlateSyncService");
    vehiclePlateSyncService.syncPlatesForLocation(locationId).catch((err) => {
      locationLogger.warn("vehicle plate sync after createSystem failed", {
        locationId,
        error: err?.message || String(err),
      });
    });
  } else if (
    systemType === "people_counting" ||
    systemType === "roll_call" ||
    systemType === "elevator"
  ) {
    shared.refreshSubscribesForSystemType(systemType, locationLogger);
    if (systemType === "people_counting") {
      try {
        require("../accessControl/soyal/soyalLocationResolver").invalidateSoyalLocationCache();
      } catch {
        // ignore
      }
    }
  } else if (systemType === "security") {
    const {
      ensureSecurityDiAlertRule,
    } = require("../../database/syncSecurityAlertRuleCatalog");
    try {
      await ensureSecurityDiAlertRule(query, locationId);
    } catch (err) {
      locationLogger.warn("security DI alert rule seed after createSystem failed", {
        locationId,
        error: err?.message || String(err),
      });
    }
  }

  return result[0].id;
}

/**
 * 更新系統（用於事務內部）
 */
async function updateSystem(query, systemId, system, options = {}) {
  const { systemType, config } = system;
  const skipExclusivity = options.skipAccessControlDeviceExclusivity === true;

  // 檢查系統是否存在
  const existing = await query(
    "SELECT system_type, system_config FROM active_location_systems WHERE id = $1",
    [systemId],
  );
  if (existing.length === 0) {
    throwApiError(
      C.LOCATION_SYSTEM_NOT_FOUND,
      `系統 ID ${systemId} 不存在`,
    );
  }

  const currentSystemType = existing[0].system_type;
  const currentSystemConfig =
    typeof existing[0].system_config === "string"
      ? (() => {
          try {
            return JSON.parse(existing[0].system_config);
          } catch {
            return {};
          }
        })()
      : existing[0].system_config || {};
  const targetSystemType = systemType || currentSystemType;

  assertValidSystemType(targetSystemType);

  let effectiveConfig = config;
  if (
    targetSystemType === "people_counting" &&
    config &&
    typeof config === "object"
  ) {
    const baseline = peopleCountingRowConfigToMergeInput(
      existing[0]?.system_config,
    );
    effectiveConfig = shallowMergePeopleCountingConfig(baseline, config);
  }

  let systemConfig = buildSystemConfig(targetSystemType, effectiveConfig);

  const locRows = await query(
    "SELECT location_id FROM active_location_systems WHERE id = $1",
    [systemId],
  );
  const vaLocationId =
    locRows[0]?.location_id != null ? Number(locRows[0].location_id) : null;

  if (
    targetSystemType === "vehicle_access" &&
    yscpVehicleFeature.shouldSkipYscp(systemConfig.data_source)
  ) {
    throwApiError(
      C.VEHICLE_ACCESS_VALIDATION_FAILED,
      "YSCP 車輛資料源已關閉，請改用 ISAPI 車牌攝影機",
    );
  }

  if (targetSystemType === "roll_call") {
    await assertRollCallAccessDevices(query, systemConfig.device_ids);
    if (!skipExclusivity && vaLocationId != null) {
      await assertAccessControlDevicesExclusiveToLocation(
        query,
        vaLocationId,
        systemConfig.device_ids,
        { lock: true },
      );
    }
  }

  if (targetSystemType === "vehicle_access") {
    systemConfig = applyVehicleAccessEpochOnSave(
      systemConfig,
      currentSystemType === "vehicle_access" ? currentSystemConfig : null,
    );
    await validateVehicleAccessConfig(systemConfig);
  }
  if (targetSystemType === "intercom") {
    await validateIntercomConfig(query, systemConfig, {
      excludeSystemId: systemId,
    });
  }
  if (vaLocationId != null) {
    await validatePeopleCountingSystemIfNeeded(
      query,
      targetSystemType,
      systemConfig,
      vaLocationId,
      true,
      { skipAccessControlDeviceExclusivity: skipExclusivity },
    );
  }
  await assertIoModuleAddresses(query, targetSystemType, systemConfig);

  await assertSystemLicensed(targetSystemType);
  await licenseQuotaService.assertSystemQuotaWithinLimit({
    query,
    systemType: targetSystemType,
    nextConfig: systemConfig,
    excludeSystemId: systemId,
  });

  await query(
    `UPDATE active_location_systems
     SET system_type = $1, system_config = $2, updated_at = CURRENT_TIMESTAMP
     WHERE id = $3`,
    [targetSystemType, JSON.stringify(systemConfig), systemId],
  );

  if (targetSystemType === "vehicle_access") {
    shared.refreshSubscribesForSystemType("vehicle_access", locationLogger);
    if (vaLocationId != null) {
      const vehiclePlateSyncService = require("../vehicleAccess/vehiclePlateSyncService");
      vehiclePlateSyncService.syncPlatesForLocation(vaLocationId).catch((err) => {
        locationLogger.warn("vehicle plate sync after updateSystem failed", {
          locationId: vaLocationId,
          error: err?.message || String(err),
        });
      });
    }
  } else if (
    targetSystemType === "people_counting" ||
    targetSystemType === "roll_call" ||
    targetSystemType === "elevator"
  ) {
    shared.refreshSubscribesForSystemType(targetSystemType, locationLogger);
    if (targetSystemType === "people_counting") {
      try {
        require("../accessControl/soyal/soyalLocationResolver").invalidateSoyalLocationCache();
      } catch {
        // ignore
      }
    }
  } else if (targetSystemType === "security" && vaLocationId != null) {
    const {
      ensureSecurityDiAlertRule,
    } = require("../../database/syncSecurityAlertRuleCatalog");
    try {
      await ensureSecurityDiAlertRule(query, vaLocationId);
    } catch (err) {
      locationLogger.warn("security DI alert rule seed after updateSystem failed", {
        locationId: vaLocationId,
        error: err?.message || String(err),
      });
    }
  }
}

/**
 * 建立地點和系統（用於事務內部）
 * 如果地點已存在，則使用現有地點並添加系統（支援跨系統共用）
 */
async function createLocationWithSystems(
  query,
  zoneId,
  location,
  userId,
  options = {},
) {
  const { name, description, systems = [], locationType } = location;
  const systemTypeScope = options.systemTypeScope || null;

  // 如果沒有 systems 但有 locationType，自動轉換為 systems 陣列（向後兼容）
  let finalSystems = systems;
  if (finalSystems.length === 0 && locationType) {
    const {
      deviceId,
      deviceIds,
      parameters,
      location: locationXY,
      modbus,
      personGroupIds,
      entryDoorIds,
      exitDoorIds,
      dataSource,
      entryDeviceIds,
      exitDeviceIds,
      entryLaneId,
      exitLaneId,
      entryCameraDeviceIds,
      exitCameraDeviceIds,
      cameraDeviceIds,
      cameraMode,
      cameraChannelId,
      config,
      equipmentKind,
      viewCategory,
      statusPoints,
      accessDeviceIds,
    } = location;

    // 如果有現成的 config，直接使用
    if (config) {
      finalSystems = [{ systemType: locationType, config }];
    } else {
      // 否則從 location 物件中提取配置
      const systemConfig = {};
      switch (locationType) {
        case "environment":
          assignFlatSystemDeviceFields(systemConfig, deviceId, deviceIds);
          if (parameters !== undefined) systemConfig.parameters = parameters;
          break;
        case "lighting":
          assignFlatSystemDeviceFields(systemConfig, deviceId, deviceIds);
          if (locationXY !== undefined) systemConfig.location = locationXY;
          if (modbus !== undefined) systemConfig.modbus = modbus;
          break;
        case "hvac":
        case "air_circulation":
        case "drainage":
        case "power":
        case "fire":
        case "emergency_rescue":
        case "smoke_alarm":
        case "security":
          assignFlatControllerFields(systemConfig, {
            deviceId,
            deviceIds,
            locationXY,
            modbus,
            equipmentKind,
            viewCategory,
            statusPoints,
          });
          if (locationType === "security") {
            if (accessDeviceIds !== undefined) {
              systemConfig.accessDeviceIds = accessDeviceIds;
            }
            if (dataSource !== undefined) {
              systemConfig.dataSource = dataSource;
            }
          }
          break;
        case "roll_call":
          assignFlatSystemDeviceFields(systemConfig, deviceId, deviceIds);
          break;
        case "people_counting":
          if (personGroupIds !== undefined)
            systemConfig.personGroupIds = personGroupIds;
          if (entryDoorIds !== undefined)
            systemConfig.entryDoorIds = entryDoorIds;
          if (exitDoorIds !== undefined) systemConfig.exitDoorIds = exitDoorIds;
          if (dataSource !== undefined) systemConfig.dataSource = dataSource;
          if (entryDeviceIds !== undefined)
            systemConfig.entryDeviceIds = entryDeviceIds;
          if (exitDeviceIds !== undefined)
            systemConfig.exitDeviceIds = exitDeviceIds;
          if (cameraDeviceIds !== undefined)
            systemConfig.cameraDeviceIds = cameraDeviceIds;
          if (entryCameraDeviceIds !== undefined)
            systemConfig.entryCameraDeviceIds = entryCameraDeviceIds;
          if (exitCameraDeviceIds !== undefined)
            systemConfig.exitCameraDeviceIds = exitCameraDeviceIds;
          if (cameraMode !== undefined) systemConfig.cameraMode = cameraMode;
          break;
        case "elevator": {
          if (location.accessDeviceIds !== undefined) {
            systemConfig.accessDeviceIds = Array.isArray(location.accessDeviceIds)
              ? location.accessDeviceIds
                  .map((id) => Number(id))
                  .filter((n) => Number.isFinite(n) && n > 0)
              : [];
          }
          if (location.panel !== undefined) systemConfig.panel = location.panel;
          if (location.floors !== undefined) systemConfig.floors = location.floors;
          if (location.ladderDevice !== undefined)
            systemConfig.ladderDevice = location.ladderDevice;
          if (location.callDevice !== undefined)
            systemConfig.callDevice = location.callDevice;
          if (location.floorDetection !== undefined)
            systemConfig.floorDetection = location.floorDetection;
          if (location.callCommandType !== undefined) {
            systemConfig.callCommandType = location.callCommandType;
          }
          break;
        }
        case "intercom":
          if (location.indoorDeviceId !== undefined) {
            systemConfig.indoorDeviceId = location.indoorDeviceId;
          } else if (deviceId !== undefined) {
            systemConfig.indoorDeviceId = deviceId;
          }
          if (location.floor !== undefined) systemConfig.floor = location.floor;
          if (location.manageDeviceId !== undefined) {
            systemConfig.manageDeviceId = location.manageDeviceId;
          }
          break;
        case "vehicle_access":
          if (entryLaneId !== undefined) systemConfig.entryLaneId = entryLaneId;
          if (exitLaneId !== undefined) systemConfig.exitLaneId = exitLaneId;
          if (dataSource !== undefined) systemConfig.dataSource = dataSource;
          if (entryCameraDeviceIds !== undefined)
            systemConfig.entryCameraDeviceIds = entryCameraDeviceIds;
          if (exitCameraDeviceIds !== undefined)
            systemConfig.exitCameraDeviceIds = exitCameraDeviceIds;
          if (cameraChannelId !== undefined)
            systemConfig.cameraChannelId = cameraChannelId;
          break;
      }

      if (Object.keys(systemConfig).length > 0) {
        finalSystems = [{ systemType: locationType, config: systemConfig }];
      }
    }
  }

  const trimmedName = validateName(name, "地點名稱");

  const parentZone = await query("SELECT id FROM active_zones WHERE id = $1 FOR SHARE", [zoneId]);
  if (!parentZone.length) throwApiError(C.LOCATION_ZONE_NOT_FOUND, "區域不存在");

  // 檢查地點是否已存在（同一區域內）
  const existingLocation = await query(
    "SELECT id, description FROM active_locations WHERE zone_id = $1 AND name = $2",
    [zoneId, trimmedName],
  );

  let locationId;

  if (existingLocation.length > 0) {
    // 地點已存在，使用現有地點
    locationId = existingLocation[0].id;

    // 如果提供了新的 description，更新它
    if (
      description !== undefined &&
      description !== existingLocation[0].description
    ) {
      await query(
        `UPDATE active_locations SET description = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [description || null, locationId],
      );
    }
  } else {
    let sortOrderToInsert = 0;
    if (location.sortOrder !== undefined && location.sortOrder !== null) {
      const so = parseInt(location.sortOrder, 10);
      if (!Number.isNaN(so) && so >= 0) sortOrderToInsert = so;
    } else {
      const maxRow = await query(
        `SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM active_locations WHERE zone_id = $1`,
        [zoneId],
      );
      sortOrderToInsert = maxRow[0]?.n ?? 0;
    }
    const locationResult = await query(
      `INSERT INTO locations (zone_id, name, description, created_by, sort_order)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [
        zoneId,
        trimmedName,
        description || null,
        userId || null,
        sortOrderToInsert,
      ],
    );
    locationId = locationResult[0].id;
  }

  if (systemTypeScope) {
    finalSystems = finalSystems.filter((s) => s?.systemType === systemTypeScope);
    if (finalSystems.length === 0) {
      return locationId;
    }
  }

  // 建立或更新系統（如果系統已存在則更新，否則建立）
  for (const system of finalSystems) {
    const { systemType } = system;
    if (!systemType) continue;

    // 檢查該地點是否已有相同類型的系統
    const existingSystem = await query(
      "SELECT id FROM active_location_systems WHERE location_id = $1 AND system_type = $2",
      [locationId, systemType],
    );

    if (existingSystem.length > 0) {
      // 系統已存在，更新它
      await updateSystem(query, existingSystem[0].id, system, options);
    } else {
      // 系統不存在，建立新系統
      await createSystem(query, locationId, system, options);
    }
  }

  return locationId;
}

/**
 * 更新地點和系統（用於事務內部）
 */
async function updateLocationWithSystems(
  query,
  locationId,
  location,
  userId,
  options = {},
) {
  const { name, description, systems } = location;
  const systemTypeScope = options.systemTypeScope || null;

  // 更新地點基本資訊
  const updates = [];
  const params = [];
  let paramIndex = 1;

  if (name !== undefined) {
    const trimmedName = validateName(name, "地點名稱");

    // 檢查當前地點的名稱
    const currentLocation = await query(
      "SELECT name FROM active_locations WHERE id = $1",
      [locationId],
    );
    const currentLocationName = (currentLocation[0]?.name || "").trim();

    // 只有當名稱真正改變時才檢查重複並更新
    if (trimmedName !== currentLocationName) {
      // 檢查是否有其他地點使用相同名稱（同一區域內）
      const nameCheck = await query(
        "SELECT id FROM active_locations WHERE zone_id = (SELECT zone_id FROM active_locations WHERE id = $1) AND name = $2 AND id != $1",
        [locationId, trimmedName],
      );
      if (nameCheck.length > 0) {
        const duplicateError = new Error(
          `地點名稱 "${trimmedName}" 已被該區域的其他地點使用。由於地點是跨系統共用的，請直接使用該地點。`,
        );
        duplicateError.statusCode = 400;
        throw duplicateError;
      }
      updates.push(`name = $${paramIndex++}`);
      params.push(trimmedName);
    }
  }

  if (description !== undefined) {
    updates.push(`description = $${paramIndex++}`);
    params.push(description);
  }

  if (updates.length > 0) {
    params.push(locationId);
    await query(
      `UPDATE active_locations SET ${updates.join(
        ", ",
      )}, updated_at = CURRENT_TIMESTAMP WHERE id = $${paramIndex}`,
      params,
    );
  }

  // 處理系統更新
  if (systems !== undefined) {
    const scopedSystems = systemTypeScope
      ? systems.filter((s) => s?.systemType === systemTypeScope)
      : systems;

    const existingSystems = await query(
      "SELECT id, system_type FROM active_location_systems WHERE location_id = $1",
      [locationId],
    );

    // 區域 PUT（locationType）：payload 僅含其他系統地點 → 不觸及
    if (systemTypeScope && scopedSystems.length === 0 && systems.length > 0) {
      return;
    }

    // 地點 PUT（locationType + systems: []）：僅移除該系統類型
    if (systemTypeScope && systems.length === 0) {
      const systemsToDelete = existingSystems
        .filter((s) => s.system_type === systemTypeScope)
        .map((s) => s.id);
      if (systemsToDelete.length > 0) {
        await query(`UPDATE location_systems SET archived_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[]) AND archived_at IS NULL`, [
          systemsToDelete,
        ]);
      }
      await deleteLocationIfNoSystemsRemain(query, locationId);
      return;
    }

    const existingSystemIds = new Set(existingSystems.map((s) => String(s.id)));
    const existingSystemTypes = new Map(
      existingSystems.map((s) => [s.system_type, s.id]),
    );

    const updatedSystemIds = new Set();
    const processedSystemTypes = new Set();

    for (const system of scopedSystems) {
      const { systemType } = system;
      if (!systemType) {
        throwApiError(C.LOCATION_SYSTEM_TYPE_REQUIRED, "系統類型不能為空");
      }

      if (processedSystemTypes.has(systemType)) {
        throwApiError(
          C.LOCATION_SYSTEM_TYPE_DUPLICATE,
          `地點不能有多個相同類型的系統: ${systemType}`,
        );
      }
      processedSystemTypes.add(systemType);

      const systemId = system.id ? String(system.id) : null;
      const existingSystemIdByType = existingSystemTypes.get(systemType);

      // 決定是更新還是創建
      if (systemId && existingSystemIds.has(systemId)) {
        // 情況1: 有 id 且存在於資料庫中，直接更新
        await updateSystem(query, parseInt(systemId), system, options);
        updatedSystemIds.add(systemId);
      } else if (existingSystemIdByType) {
        // 情況2: 沒有 id 或 id 不存在，但該 system_type 已存在，更新現有系統
        await updateSystem(query, existingSystemIdByType, system, options);
        updatedSystemIds.add(String(existingSystemIdByType));
      } else {
        // 情況3: 該 system_type 不存在，創建新系統
        const newSystemId = await createSystem(query, locationId, system, options);
        updatedSystemIds.add(String(newSystemId));
      }
    }

    // 刪除不在更新列表中的系統（有 systemTypeScope 時僅刪該類型）
    const systemsToDelete = systemTypeScope
      ? existingSystems
          .filter(
            (s) =>
              s.system_type === systemTypeScope &&
              !updatedSystemIds.has(String(s.id)),
          )
          .map((s) => String(s.id))
      : Array.from(existingSystemIds).filter((id) => !updatedSystemIds.has(id));
    if (systemsToDelete.length > 0) {
      await query(`UPDATE location_systems SET archived_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[]) AND archived_at IS NULL`, [
        systemsToDelete.map((id) => parseInt(id)),
      ]);
    }

    await deleteLocationIfNoSystemsRemain(query, locationId);
  }
}

module.exports = {
  assertAccessControlDevicesExclusiveToLocation,
  assertPayloadAccessControlDeviceExclusivity,
  assertSoyalEndpointsExclusiveToLocation,
  assertPayloadSoyalEndpointExclusivity,
  peopleCountingRowConfigToMergeInput,
  shallowMergePeopleCountingConfig,
  buildSystemConfig,
  assertSystemLicensed,
  createSystem,
  updateSystem,
  createLocationWithSystems,
  updateLocationWithSystems,
};
