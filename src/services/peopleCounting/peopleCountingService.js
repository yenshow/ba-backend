/**
 * 人流統計地點管理服務
 *
 * 使用統一地點管理架構，location_type = 'people_counting'。
 * 兩大流程：data_source = 'yscp'（YSCP 資料庫，人員/統計來自外部）；data_source = 'access_control'（門禁設備本系統，人員與權限由人員管理 API 處理）。
 */

const { getModuleDisplayNameByCode } = require("../../access/catalog");
const {
  peopleCounting: yscpFeature,
} = require("../../utils/yscpSystemFeature");

const peopleCountingModuleLabel = () =>
  getModuleDisplayNameByCode("system.people_counting") ?? "門禁管理";
const locationService = require("../location/locationService");
const logger = require("../../utils/logger");
const C = require("../../utils/apiErrorCodes");
const {
  throwApiError,
  rethrowIfApiError,
  causeDetails,
} = require("../../utils/apiErrors");
const yscpProvider = require("./providers/yscpProvider");
const accessControlProvider = require("./providers/accessControlProvider");
const isapiCameraProvider = require("./providers/isapiCameraProvider");
const soyalProvider = require("./providers/soyalProvider");
const { normalizeLogDisplayColumns } = require("./logDisplayColumns");
const { ENTRY_EXIT_MAX_RECORDS } = require("../entryExit/resolveTimeOptions");
const { validateLocationData } = require("./peopleCountingValidation");
const {
  parsePeopleCountingConfigFields,
  enrichOptionsWithStatsReset,
  normalizePeopleCountingDataSource,
  DATA_SOURCE,
} = require("./peopleCountingConfig");
const {
  performLocationStatsReset,
} = require("../entryExit/locationStatsReset");
const {
  emitPeopleCountingStatsReset,
} = require("../websocket/websocketService");
const {
  toApiSoyalBindings,
} = require("../accessControl/soyal/soyalMappingUtils");
const db = require("../../database/db");

const PROVIDERS = {
  [DATA_SOURCE.YSCP]: yscpProvider,
  [DATA_SOURCE.ACCESS_CONTROL]: accessControlProvider,
  [DATA_SOURCE.ISAPI_CAMERA]: isapiCameraProvider,
  [DATA_SOURCE.SOYAL]: soyalProvider,
};
const getProvider = (dataSource) =>
  PROVIDERS[normalizePeopleCountingDataSource(dataSource)] || null;

// ========== 統一錯誤處理和驗證工具 ==========

/**
 * 統一錯誤處理包裝器
 * 用於業務邏輯錯誤（關鍵錯誤，需要拋出）
 * @param {Function} fn - 異步函數
 * @param {string} errorMessage - 錯誤訊息前綴
 * @param {Object} context - 上下文信息
 * @returns {Promise} 函數執行結果
 */
async function handleServiceError(fn, errorMessage, context = {}) {
  try {
    return await fn();
  } catch (error) {
    rethrowIfApiError(error);
    logger.error(errorMessage, {
      error,
      ...context,
      module: "peopleCountingService",
    });
    throwApiError(C.PEOPLE_COUNTING_OPERATION_FAILED, errorMessage, {
      statusCode: 500,
      details: causeDetails(error),
    });
  }
}

/**
 * 統一非關鍵錯誤處理（降級處理）
 * 用於非關鍵錯誤（可返回預設值）
 * @param {Function} fn - 異步函數
 * @param {string} warnMessage - 警告訊息
 * @param {*} defaultValue - 預設返回值
 * @param {Object} context - 上下文信息
 * @returns {Promise} 函數執行結果或預設值
 */
async function handleNonCriticalError(
  fn,
  warnMessage,
  defaultValue,
  context = {},
) {
  try {
    return await fn();
  } catch (error) {
    logger.warn(warnMessage, {
      error: error?.message || String(error),
      ...context,
      module: "peopleCountingService",
    });
    return defaultValue;
  }
}

/**
 * 確保陣列值
 * @param {*} value - 值
 * @returns {Array} 陣列
 */
function ensureArray(value) {
  return Array.isArray(value) ? value : [];
}

// ========== 地點管理 API ==========

/**
 * 取得人流統計地點列表
 */
async function getPeopleCountingLocations(options = {}) {
  return handleServiceError(
    async () => {
      const { zoneId } = options;

      // 使用統一服務，篩選 people_counting 類型
      const result = await locationService.getZones({
        locationType: "people_counting",
      });
      const zones = result.zones;

      // 如果指定了 zoneId，只返回該區域的地點
      if (zoneId) {
        const zone = zones.find((z) => String(z.id) === String(zoneId));
        if (zone) {
          return {
            locations: ensureArray(zone.locations),
          };
        }
        return { locations: [] };
      }

      // 返回所有地點（扁平化）
      const allLocations = zones.flatMap((zone) => ensureArray(zone.locations));
      return {
        locations: allLocations,
      };
    },
    `取得${peopleCountingModuleLabel()}地點列表失敗`,
    { options },
  );
}

/**
 * 取得單一地點
 */
async function getPeopleCountingLocationById(id) {
  return handleServiceError(
    async () => {
      // 先取得地點
      const locationResult = await locationService.getLocationById(id);
      const location = locationResult.location;

      // 驗證地點類型：檢查 systems 中是否有 people_counting 系統
      const hasPeopleCountingSystem = ensureArray(location.systems).some(
        (sys) => sys.systemType === "people_counting",
      );

      if (!hasPeopleCountingSystem) {
        throwApiError(C.PEOPLE_COUNTING_VALIDATION_FAILED, "地點類型不正確");
      }

      return { location };
    },
    `取得${peopleCountingModuleLabel()}地點失敗`,
    { id },
  );
}

/**
 * 建立人流統計地點
 */
async function createPeopleCountingLocation(locationData, userId) {
  return handleServiceError(
    async () => {
      const {
        name,
        zoneId,
        personGroupIds = [],
        entryDoorIds = [],
        exitDoorIds = [],
        dataSource = "yscp",
        entryDeviceIds = [],
        exitDeviceIds = [],
        cameraDeviceIds,
        entryCameraDeviceIds,
        exitCameraDeviceIds,
        preferRegion,
        cameraMode,
        entryEventCameraDeviceId,
        entryEventCameraNvrTrackId,
        exitEventCameraDeviceId,
        exitEventCameraNvrTrackId,
      } = locationData;

      validateLocationData(locationData, false);

      const result = await locationService.createLocation(
        {
          zoneId: parseInt(zoneId),
          name: name.trim(),
          locationType: "people_counting",
          config: {
            personGroupIds,
            entryDoorIds,
            exitDoorIds,
            dataSource,
            entryDeviceIds,
            exitDeviceIds,
            cameraDeviceIds,
            entryCameraDeviceIds,
            exitCameraDeviceIds,
            cameraChannelId: 1,
            preferRegion,
            cameraMode,
            entryEventCameraDeviceId,
            entryEventCameraNvrTrackId,
            exitEventCameraDeviceId,
            exitEventCameraNvrTrackId,
          },
        },
        userId,
      );

      return {
        message: `${peopleCountingModuleLabel()}地點建立成功`,
        location: result.location,
      };
    },
    `建立${peopleCountingModuleLabel()}地點失敗`,
    { userId },
  );
}

/**
 * 更新人流統計地點
 */
async function updatePeopleCountingLocation(id, locationData, userId) {
  return handleServiceError(
    async () => {
      const {
        name,
        personGroupIds,
        entryDoorIds,
        exitDoorIds,
        dataSource,
        entryDeviceIds,
        exitDeviceIds,
        cameraDeviceIds,
        entryCameraDeviceIds,
        exitCameraDeviceIds,
        preferRegion,
        cameraMode,
        entryEventCameraDeviceId,
        entryEventCameraNvrTrackId,
        exitEventCameraDeviceId,
        exitEventCameraNvrTrackId,
      } = locationData;

      const existing = await getPeopleCountingLocationById(id);
      validateLocationData(locationData, true);

      const updates = {};
      if (name !== undefined) {
        updates.name = name.trim();
      }

      const pcSystem = ensureArray(existing.location.systems).find(
        (s) => s.systemType === "people_counting",
      );
      const existingConfig = pcSystem?.config || {};
      const resetFields = parsePeopleCountingConfigFields(existingConfig);
      const currentConfig = {
        person_group_ids: existingConfig.personGroupIds || [],
        entry_door_ids: Array.isArray(existingConfig.entryDoorIds)
          ? existingConfig.entryDoorIds
          : [],
        exit_door_ids: Array.isArray(existingConfig.exitDoorIds)
          ? existingConfig.exitDoorIds
          : [],
        data_source: existingConfig.dataSource || "yscp",
        entry_device_ids: Array.isArray(existingConfig.entryDeviceIds)
          ? existingConfig.entryDeviceIds
          : [],
        exit_device_ids: Array.isArray(existingConfig.exitDeviceIds)
          ? existingConfig.exitDeviceIds
          : [],
        camera_device_ids: Array.isArray(existingConfig.cameraDeviceIds)
          ? existingConfig.cameraDeviceIds
              .map((id) => Number(id))
              .filter((n) => Number.isFinite(n) && n > 0)
          : [],
        entry_camera_device_ids: resetFields.entryCameraDeviceIds,
        exit_camera_device_ids: resetFields.exitCameraDeviceIds,
        camera_channel_id: 1,
        prefer_region: existingConfig.preferRegion ?? false,
        camera_mode: resetFields.cameraMode,
        stats_reset_at: resetFields.statsResetAt ?? undefined,
      };

      const config = {
        ...currentConfig,
        ...(personGroupIds !== undefined && {
          person_group_ids: personGroupIds,
        }),
        ...(entryDoorIds !== undefined && { entry_door_ids: entryDoorIds }),
        ...(exitDoorIds !== undefined && { exit_door_ids: exitDoorIds }),
        ...(dataSource !== undefined && { data_source: dataSource }),
        ...(entryDeviceIds !== undefined && {
          entry_device_ids: entryDeviceIds,
        }),
        ...(exitDeviceIds !== undefined && {
          exit_device_ids: exitDeviceIds,
        }),
        ...(cameraDeviceIds !== undefined && {
          camera_device_ids: Array.isArray(cameraDeviceIds)
            ? cameraDeviceIds
                .map((id) => Number(id))
                .filter((n) => Number.isFinite(n) && n > 0)
            : [],
        }),
        ...(entryCameraDeviceIds !== undefined && {
          entry_camera_device_ids: Array.isArray(entryCameraDeviceIds)
            ? entryCameraDeviceIds
                .map((id) => Number(id))
                .filter((n) => Number.isFinite(n) && n > 0)
            : [],
        }),
        ...(exitCameraDeviceIds !== undefined && {
          exit_camera_device_ids: Array.isArray(exitCameraDeviceIds)
            ? exitCameraDeviceIds
                .map((id) => Number(id))
                .filter((n) => Number.isFinite(n) && n > 0)
            : [],
        }),
        ...(preferRegion !== undefined && {
          prefer_region: preferRegion,
        }),
        ...(cameraMode !== undefined && {
          camera_mode: cameraMode,
        }),
      };

      const systemId = pcSystem?.id ? String(pcSystem.id) : null;

      const updateData = {
        ...(updates.name && { name: updates.name }),
        systems: [
          {
            ...(systemId && { id: systemId }),
            systemType: "people_counting",
            config: {
              personGroupIds: config.person_group_ids,
              entryDoorIds: config.entry_door_ids,
              exitDoorIds: config.exit_door_ids,
              dataSource: config.data_source,
              entryDeviceIds: config.entry_device_ids,
              exitDeviceIds: config.exit_device_ids,
              cameraDeviceIds: config.camera_device_ids,
              entryCameraDeviceIds: config.entry_camera_device_ids,
              exitCameraDeviceIds: config.exit_camera_device_ids,
              cameraChannelId: 1,
              preferRegion: config.prefer_region,
              cameraMode: config.camera_mode,
              entryEventCameraDeviceId,
              entryEventCameraNvrTrackId,
              exitEventCameraDeviceId,
              exitEventCameraNvrTrackId,
              statsResetAt: config.stats_reset_at ?? undefined,
            },
          },
        ],
      };

      const result = await locationService.updateLocation(
        id,
        updateData,
        userId,
      );

      return {
        message: `${peopleCountingModuleLabel()}地點更新成功`,
        location: result.location,
      };
    },
    `更新${peopleCountingModuleLabel()}地點失敗`,
    { id, userId },
  );
}

/**
 * 刪除人流統計地點
 */
async function deletePeopleCountingLocation(id) {
  return handleServiceError(
    async () => {
      // 驗證地點是否存在且類型正確
      await getPeopleCountingLocationById(id);

      // 使用統一服務刪除地點
      const result = await locationService.deleteLocation(id);

      return result;
    },
    `刪除${peopleCountingModuleLabel()}地點失敗`,
    { id },
  );
}

// ========== 業務邏輯 API ==========

/**
 * 取得所有工地列表（含統計）
 * 協調層：依 data_source 委派 provider.getSiteData / getSitesData
 */
async function getSites() {
  return handleServiceError(async () => {
    const locationsResult = await locationService.getZones({
      locationType: "people_counting",
    });
    const allLocations = ensureArray(locationsResult.zones).flatMap((zone) =>
      ensureArray(zone.locations),
    );
    if (allLocations.length === 0) return { sites: [] };

    const yscpList = [];
    const accessControlList = [];
    const isapiCameraList = [];
    const soyalList = [];
    for (const loc of allLocations) {
      const ds = normalizePeopleCountingDataSource(
        getPeopleCountingConfig(loc).dataSource,
      );
      if (yscpFeature.shouldSkipYscp(ds)) continue;
      if (ds === DATA_SOURCE.ACCESS_CONTROL) accessControlList.push(loc);
      else if (ds === DATA_SOURCE.ISAPI_CAMERA) isapiCameraList.push(loc);
      else if (ds === DATA_SOURCE.SOYAL) soyalList.push(loc);
      else yscpList.push(loc);
    }

    const sites = [];
    if (yscpList.length > 0) {
      const yscpDataMap = await yscpProvider.getSitesData(
        yscpList,
        getPeopleCountingConfig,
      );
      for (const location of yscpList) {
        const locationId = normalizeId(location.id);
        const data = yscpDataMap.get(locationId);
        if (!data) continue;
        sites.push({
          id: locationId,
          name: location.name,
          dataSource: DATA_SOURCE.YSCP,
          entryCount: data.entryCount,
          exitCount: data.exitCount,
          currentCount: data.currentCount ?? 0,
          units: data.units,
        });
      }
    }
    for (const location of accessControlList) {
      const locationId = normalizeId(location.id);
      const siteConfig = getPeopleCountingConfig(location);
      const data = await accessControlProvider.getSiteData(
        locationId,
        siteConfig,
      );
      sites.push({
        id: locationId,
        name: location.name,
        dataSource: DATA_SOURCE.ACCESS_CONTROL,
        entryCount: data.entryCount,
        exitCount: data.exitCount,
        currentCount: data.currentCount ?? 0,
        units: data.units,
      });
    }
    for (const location of isapiCameraList) {
      const locationId = normalizeId(location.id);
      const siteConfig = getPeopleCountingConfig(location);
      let data;
      try {
        data = await isapiCameraProvider.getSiteData(locationId, siteConfig);
      } catch (error) {
        data = { entryCount: 0, exitCount: 0, currentCount: 0, units: [] };
      }
      sites.push({
        id: locationId,
        name: location.name,
        dataSource: DATA_SOURCE.ISAPI_CAMERA,
        cameraMode: siteConfig.cameraMode,
        entryCount: data.entryCount,
        exitCount: data.exitCount,
        currentCount: data.currentCount ?? 0,
        units: data.units,
      });
    }
    for (const location of soyalList) {
      const locationId = normalizeId(location.id);
      const siteConfig = getPeopleCountingConfig(location);
      let data;
      try {
        data = await soyalProvider.getSiteData(locationId, siteConfig);
      } catch (error) {
        data = { entryCount: 0, exitCount: 0, currentCount: 0, units: [] };
      }
      sites.push({
        id: locationId,
        name: location.name,
        dataSource: DATA_SOURCE.SOYAL,
        entryCount: data.entryCount,
        exitCount: data.exitCount,
        currentCount: data.currentCount ?? 0,
        units: data.units,
      });
    }
    return { sites };
  }, "取得工地列表失敗");
}

/**
 * 取得工地統計
 * 協調層：依 data_source 委派 provider.getSiteData，回傳 entryCount / exitCount / currentCount
 */
async function getSiteStats(siteId) {
  return handleServiceError(
    async () => {
      const { dataSource, ...siteCfg } = await getSiteConfig(siteId);
      if (yscpFeature.shouldSkipYscp(dataSource)) {
        return yscpFeature.emptySiteStats();
      }
      const provider = getProvider(dataSource);
      if (!provider) return yscpFeature.emptySiteStats();
      const data = await provider.getSiteData(siteId, siteCfg);
      return {
        entryCount: data.entryCount,
        exitCount: data.exitCount,
        currentCount: data.currentCount ?? 0,
      };
    },
    "取得工地統計失敗",
    { siteId },
  );
}

async function getSiteLogs(siteId, options = {}) {
  return handleServiceError(
    async () => {
      const { dataSource, ...siteConfig } = await getSiteConfig(siteId);
      if (yscpFeature.shouldSkipYscp(dataSource)) {
        return { logs: [], total: 0 };
      }
      const provider = getProvider(dataSource);
      if (!provider) return { logs: [], total: 0 };
      const enriched = enrichOptionsWithStatsReset(siteConfig, options);
      return await provider.getSiteLogs(siteId, siteConfig, enriched);
    },
    "取得工地進出場記錄失敗",
    { siteId, options },
  );
}

async function resetSiteStats(siteId, userId = null) {
  const resetAt = await performLocationStatsReset({
    systemType: "people_counting",
    scope: "people_counting",
    locationId: siteId,
    notFoundMessage: "地點未設定人流統計系統",
    userId,
  });
  emitPeopleCountingStatsReset({ locationId: siteId, statsResetAt: resetAt });
  return { statsResetAt: resetAt };
}

const ALL_SITE_LOGS_CONCURRENCY = 5;

function filterLogsBySearch(logs, search) {
  const q = search != null ? String(search).trim().toLowerCase() : "";
  if (!q) return logs;
  return logs.filter((log) => {
    const emp =
      log.employeeId != null ? String(log.employeeId).trim().toLowerCase() : "";
    const name =
      log.personName != null ? String(log.personName).trim().toLowerCase() : "";
    return emp.includes(q) || name.includes(q);
  });
}

/**
 * 跨工地進出場記錄（完整報表）
 * @param {Object} options - startTime, endTime, siteId?, search?, limit?, offset?
 */
async function getAllSiteLogs(options = {}) {
  return handleServiceError(
    async () => {
      const {
        siteId: filterSiteId,
        search,
        limit,
        offset,
        ...timeOpts
      } = options;
      const globalLimit = Math.min(
        Math.max(Number(limit) || ENTRY_EXIT_MAX_RECORDS, 1),
        ENTRY_EXIT_MAX_RECORDS,
      );
      const offsetNum = Math.max(Number(offset) || 0, 0);

      const locationsResult = await locationService.getZones({
        locationType: "people_counting",
      });
      let allLocations = ensureArray(locationsResult.zones).flatMap((zone) =>
        ensureArray(zone.locations),
      );

      if (filterSiteId != null && filterSiteId !== "") {
        const sid = normalizeId(filterSiteId);
        allLocations = allLocations.filter(
          (loc) => normalizeId(loc.id) === sid,
        );
      }

      const siteIds = [];
      for (const loc of allLocations) {
        const ds = getPeopleCountingConfig(loc).dataSource || "yscp";
        if (yscpFeature.shouldSkipYscp(ds)) continue;
        siteIds.push(normalizeId(loc.id));
      }

      // 各站取「足以構成全域 offset+limit」的最新列即可，避免每站拉滿 MAX
      const perSiteLimit = String(search ?? "").trim()
        ? ENTRY_EXIT_MAX_RECORDS
        : Math.min(ENTRY_EXIT_MAX_RECORDS, offsetNum + globalLimit);
      const perSiteOpts = {
        ...timeOpts,
        limit: perSiteLimit,
        offset: 0,
      };

      const merged = [];
      for (let i = 0; i < siteIds.length; i += ALL_SITE_LOGS_CONCURRENCY) {
        const batch = siteIds.slice(i, i + ALL_SITE_LOGS_CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map(async (siteId) => {
            const { logs } = await getSiteLogs(siteId, perSiteOpts);
            return (logs || []).map((log) => ({
              ...log,
              locationId: siteId,
            }));
          }),
        );
        for (const r of results) {
          if (r.status === "fulfilled") {
            merged.push(...r.value);
          } else {
            logger.warn("跨工地進出場記錄：單站查詢失敗", {
              error: r.reason?.message || r.reason,
              module: "peopleCountingService",
            });
          }
        }
      }

      merged.sort(
        (a, b) =>
          new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
      );

      const filtered = filterLogsBySearch(merged, search);
      const page = filtered.slice(offsetNum, offsetNum + globalLimit);

      return { logs: page };
    },
    "取得跨工地進出場記錄失敗",
    { options },
  );
}

/**
 * 取得單位人員列表
 * 協調層：依 data_source 委派 provider.getUnitPersonnel
 */
const YSCP_FALLBACK_CONFIG = {
  entryDoorIds: [],
  exitDoorIds: [],
  personGroupIds: [],
};

async function getUnitPersonnel(unitId, siteId = null) {
  return handleServiceError(
    async () => {
      let dataSource = "yscp";
      let cfg = YSCP_FALLBACK_CONFIG;

      if (siteId) {
        const siteConfig = await handleNonCriticalError(
          async () => await getSiteConfig(siteId),
          "無法取得工地配置，使用預設值",
          null,
          { siteId, unitId },
        );
        if (siteConfig) {
          ({ dataSource, ...cfg } = siteConfig);
        }
      }

      if (yscpFeature.shouldSkipYscp(dataSource)) {
        return yscpFeature.emptyUnitPersonnel();
      }
      const provider = getProvider(dataSource);
      if (!provider) return yscpFeature.emptyUnitPersonnel();

      return provider.getUnitPersonnel(unitId, siteId, cfg);
    },
    "取得單位人員列表失敗",
    { unitId, siteId },
  );
}

// ========== 共同邏輯：地點與 config ==========

/**
 * 從地點取得人流統計系統配置
 * @param {Object} location - 地點物件
 * @returns {Object} 人流地點解析後的設定欄位
 */
function getPeopleCountingConfig(location) {
  const peopleCountingSystem = ensureArray(location.systems).find(
    (sys) => sys.systemType === "people_counting",
  );
  const rawConfig = peopleCountingSystem?.config || {};
  const resetFields = parsePeopleCountingConfigFields(rawConfig);
  const soyal = toApiSoyalBindings({
    entry_soyal_device_id:
      rawConfig.entrySoyalDeviceId ?? rawConfig.entry_soyal_device_id,
    exit_soyal_device_id:
      rawConfig.exitSoyalDeviceId ?? rawConfig.exit_soyal_device_id,
    entry_soyal_area: rawConfig.entrySoyalArea ?? rawConfig.entry_soyal_area,
    entry_soyal_node: rawConfig.entrySoyalNode ?? rawConfig.entry_soyal_node,
    entry_soyal_door: rawConfig.entrySoyalDoor ?? rawConfig.entry_soyal_door,
    entry_soyal_io_bank:
      rawConfig.entrySoyalIoBank ?? rawConfig.entry_soyal_io_bank,
    exit_soyal_area: rawConfig.exitSoyalArea ?? rawConfig.exit_soyal_area,
    exit_soyal_node: rawConfig.exitSoyalNode ?? rawConfig.exit_soyal_node,
    exit_soyal_door: rawConfig.exitSoyalDoor ?? rawConfig.exit_soyal_door,
    exit_soyal_io_bank:
      rawConfig.exitSoyalIoBank ?? rawConfig.exit_soyal_io_bank,
  });
  return {
    peopleCountingSystem,
    entryDoorIds: ensureArray(rawConfig.entryDoorIds),
    exitDoorIds: ensureArray(rawConfig.exitDoorIds),
    personGroupIds: ensureArray(rawConfig.personGroupIds),
    dataSource: normalizePeopleCountingDataSource(rawConfig.dataSource),
    entryDeviceIds: ensureArray(rawConfig.entryDeviceIds),
    exitDeviceIds: ensureArray(rawConfig.exitDeviceIds),
    cameraDeviceIds: resetFields.cameraDeviceIds,
    entryCameraDeviceIds: resetFields.entryCameraDeviceIds,
    exitCameraDeviceIds: resetFields.exitCameraDeviceIds,
    cameraChannelId: 1,
    preferRegion: rawConfig.preferRegion ?? false,
    cameraMode: resetFields.cameraMode,
    logDisplayColumns: normalizeLogDisplayColumns(rawConfig.logDisplayColumns),
    statsResetAt: resetFields.statsResetAt,
    faceSimilarityThreshold: resetFields.faceSimilarityThreshold,
    entrySoyalDeviceId: soyal.entrySoyalDeviceId,
    exitSoyalDeviceId: soyal.exitSoyalDeviceId,
    entrySoyalArea: soyal.entrySoyalArea,
    entrySoyalNode: soyal.entrySoyalNode,
    entrySoyalDoor: soyal.entrySoyalDoor,
    entrySoyalIoBank: soyal.entrySoyalIoBank,
    exitSoyalArea: soyal.exitSoyalArea,
    exitSoyalNode: soyal.exitSoyalNode,
    exitSoyalDoor: soyal.exitSoyalDoor,
    exitSoyalIoBank: soyal.exitSoyalIoBank,
  };
}

/**
 * 取得工地配置（統一處理地點取得和配置解析）
 * @param {number} siteId - 工地 ID
 */
async function getSiteConfig(siteId) {
  const locationResult = await getPeopleCountingLocationById(siteId);
  const location = locationResult.location;
  const config = getPeopleCountingConfig(location);
  return {
    location,
    personGroupIds: config.personGroupIds,
    entryDoorIds: config.entryDoorIds,
    exitDoorIds: config.exitDoorIds,
    dataSource: config.dataSource,
    entryDeviceIds: config.entryDeviceIds,
    exitDeviceIds: config.exitDeviceIds,
    cameraDeviceIds: config.cameraDeviceIds,
    entryCameraDeviceIds: config.entryCameraDeviceIds,
    exitCameraDeviceIds: config.exitCameraDeviceIds,
    cameraChannelId: 1,
    preferRegion: config.preferRegion,
    cameraMode: config.cameraMode,
    statsResetAt: config.statsResetAt,
  };
}

/**
 * 統一 ID 類型轉換（確保 ID 為數字）
 * @param {string|number} id - ID 值
 * @returns {number} 轉換後的數字 ID
 */
function normalizeId(id) {
  return typeof id === "string" ? Number(id) : id;
}

module.exports = {
  // 地點管理
  getPeopleCountingLocations,
  getPeopleCountingLocationById,
  createPeopleCountingLocation,
  updatePeopleCountingLocation,
  deletePeopleCountingLocation,
  // 輔助函數（供其他模組使用）
  getPeopleCountingConfig,
  // 業務邏輯 API
  getSites,
  getSiteStats,
  getSiteLogs,
  getAllSiteLogs,
  getUnitPersonnel,
  resetSiteStats,
};
