const db = require("../../database/db");
const {
  parseConfig,
  stringifyConfig,
  validateDeviceConfig,
  validateLoggingConfig,
  isHcnetSdkController,
  ensureControllerHcnetProtocol,
  resolveHcnetSdkPort,
} = require("../../utils/deviceHelpers");
const websocketService = require("../websocket/websocketService");
const licenseQuotaService = require("../license/licenseQuotaService");
const mediaMTXConfigSyncService = require("../communication/mediaMTXConfigSyncService");
const mediaMTXService = require("../communication/mediaMTXService");
const logger = require("../../utils/logger");
const C = require("../../utils/apiErrorCodes");
const { throwApiError, causeDetails } = require("../../utils/apiErrors");
const {
  rethrowIfApiError,
  failDeviceList,
  failDeviceGet,
  failDeviceCreate,
  failDeviceUpdate,
  failDeviceDelete,
} = require("../../utils/deviceErrors");
const {
  normalizeDeviceTypeCode,
  getDeviceTypeName,
} = require("../../constants/deviceTypes");
const {
  invalidateDeviceLoggingConfig,
} = require("./deviceLoggingConfig");
const {
  isDeviceEnableFeatureActive,
} = require("./deviceEnabledFilter");

const deviceLogger = logger.createLogger("deviceService");
const {
  CAMERA_CATEGORY_FIRE_DETECTION,
} = require("../../constants/cameraModelCategories");

const isFireDetectionCategory = (categoryCode) =>
  String(categoryCode || "").trim().toLowerCase() ===
  CAMERA_CATEGORY_FIRE_DETECTION;

function scheduleThermalSubscribeRefresh(reason) {
  // thermal_tma 對應 feature=surveillance（見 isapiSubscribeHub.PROFILE_FEATURE_KEYS）
  void require("../isapi/isapiSubscribeHub")
    .refreshForFeature("surveillance")
    .catch((error) => {
      deviceLogger.warn("火災檢測訂閱刷新失敗", {
        reason,
        error: error?.message || String(error),
      });
    });
}

const {
  isSoyalLinkCategory,
} = require("../../constants/soyalLinkDevice");

/** 依型號 category_code=nvr 對齊 config.is_nvr */
const applyCameraNvrFlagFromModel = (config, categoryCode) => {
  if (!config || typeof config !== "object") return;
  const isNvrCategory = String(categoryCode || "").trim().toLowerCase() === "nvr";
  config.is_nvr = isNvrCategory;
};

/** 依型號 category_code=soyal_701 對齊 config.is_soyal_link */
const applySoyalLinkFlagFromModel = (config, categoryCode) => {
  if (!config || typeof config !== "object") return;
  config.is_soyal_link = isSoyalLinkCategory(categoryCode);
};

const parseEnabledFlag = (value, fallback = true) => {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (s === "true" || s === "1") return true;
    if (s === "false" || s === "0") return false;
  }
  return fallback;
};

const {
  sealDeviceConfigForStorage,
  mergeDeviceConfigPassword,
  redactDeviceConfigForApi,
} = require("../../utils/deviceConfigCrypto");

const normalizeDeviceRow = (device) => ({
  ...device,
  enabled: parseEnabledFlag(device?.enabled, true),
  type_name: getDeviceTypeName(device.type_code),
  config: parseConfig(device.config),
});

/** HTTP 回應用：遮罩 password／rtsp userinfo */
const toApiDevice = (device) => {
  if (!device) return device;
  return {
    ...device,
    config: redactDeviceConfigForApi(device.config),
  };
};

/**
 * 啟用狀態變更後：刷新訂閱／佈防；停用時結清警報並標 offline。
 */
async function reconcileAfterDeviceEnabledChange(deviceId, enabled, userId = null) {
  const id = Number(deviceId);
  if (!Number.isFinite(id) || id <= 0) return;

  try {
    require("../location/locationShared").refreshAfterLocationOrZoneDelete(
      deviceLogger,
    );
  } catch (e) {
    deviceLogger.warn("設備啟用變更後訂閱刷新失敗", {
      deviceId: id,
      error: e?.message || String(e),
    });
  }

  try {
    const licenseRuntimeService = require("../license/licenseRuntimeService");
    await licenseRuntimeService.reconcileIntercomArmingAfterDeviceChange();
    await licenseRuntimeService.reconcileElevatorArmingAfterLocationChange();
  } catch (e) {
    deviceLogger.warn("設備啟用變更後佈防 reconcile 失敗", {
      deviceId: id,
      error: e?.message || String(e),
    });
  }

  if (enabled === false) {
    try {
      const alertService = require("../alerts/alertService");
      for (const source of [
        alertService.ALERT_SOURCES.DEVICE,
        alertService.ALERT_SOURCES.ENERGY,
      ]) {
        await alertService.updateAllAlertTypesStatus(
          source,
          id,
          alertService.ALERT_STATUS.IGNORED,
          userId,
        );
      }
    } catch (e) {
      deviceLogger.warn("停用設備時結清警報失敗", {
        deviceId: id,
        error: e?.message || String(e),
      });
    }

    try {
      require("./deviceConnectivityService").markDeviceOffline(id, {
        broadcast: true,
      });
    } catch (e) {
      deviceLogger.warn("停用設備時標 offline 失敗", {
        deviceId: id,
        error: e?.message || String(e),
      });
    }
  }
}

/** 視訊對講 unitType 由型號 config 決定，設備表單不另選角色 */
function applyVideoIntercomModelDefaults(config, modelConfig, modelPort) {
  const unitType = String(modelConfig?.unitType || "").trim();
  if (unitType) {
    config.unitType = unitType;
  }
  if (config.port === undefined || config.port === null) {
    config.port = modelPort ?? 8000;
  }
  if (
    unitType === "indoor" &&
    (config.sipPort === undefined || config.sipPort === null)
  ) {
    config.sipPort = modelConfig?.sipPort ?? 5060;
  }
}

async function applyControllerConnectionConfig({
  config,
  modelConfig,
  modelPort,
  modelUnitId,
  typeCode,
  existingConfig = null,
  excludeDeviceId = null,
}) {
  const host = String(config.host || existingConfig?.host || "").trim();
  if (!host) {
    throwApiError(
      C.DEVICE_CONTROLLER_HOST_REQUIRED,
      "controller 類型需要 host (主機位址)",
    );
  }
  if (!config.host) config.host = host;

  if (isHcnetSdkController(config, modelConfig)) {
    config.protocol = "hcnet_sdk";
    config.port = resolveHcnetSdkPort(
      { port: config.port ?? existingConfig?.port },
      modelPort,
    );
    delete config.unitId;

    const params = [typeCode, host, config.port];
    let sql = `SELECT id FROM devices 
      WHERE archived_at IS NULL AND type_code = ? 
      AND config->>'host' = ? 
      AND (config->>'port')::integer = ?`;
    if (excludeDeviceId != null) {
      sql += " AND id != ?";
      params.push(excludeDeviceId);
    }
    const existing = await db.query(sql, params);
    if (existing.length > 0) {
      throwApiError(
        C.DEVICE_DUPLICATE_CONNECTION,
        "已有相同連接配置的設備（host + port）",
      );
    }
    return;
  }

  if (
    config.port === undefined &&
    modelPort === null &&
    existingConfig?.port === undefined
  ) {
    throwApiError(
      C.DEVICE_CONTROLLER_PORT_REQUIRED,
      "controller 類型需要 port (端口)，請在型號或設備中填寫",
    );
  }

  const finalPort = config.port ?? modelPort ?? existingConfig?.port;
  config.port = finalPort;

  if (config.unitId === undefined) {
    if (modelUnitId !== null) {
      config.unitId = modelUnitId;
    } else if (host && finalPort) {
      const params = [typeCode, host, finalPort];
      let sql = `SELECT config FROM devices 
        WHERE archived_at IS NULL AND type_code = ? 
        AND config->>'host' = ? 
        AND (config->>'port')::integer = ?`;
      if (excludeDeviceId != null) {
        sql += " AND id != ?";
        params.push(excludeDeviceId);
      }
      const existingDevices = await db.query(sql, params);

      const usedUnitIds = new Set();
      existingDevices.forEach((device) => {
        const deviceConfig = parseConfig(device.config);
        if (deviceConfig?.unitId !== undefined) {
          usedUnitIds.add(deviceConfig.unitId);
        }
      });

      const preservedUnitId = existingConfig?.unitId;
      if (preservedUnitId !== undefined && !usedUnitIds.has(preservedUnitId)) {
        config.unitId = preservedUnitId;
      } else {
        let autoUnitId = 1;
        while (usedUnitIds.has(autoUnitId) && autoUnitId <= 255) {
          autoUnitId++;
        }
        if (autoUnitId > 255) {
          throwApiError(
            C.DEVICE_UNIT_ID_EXHAUSTED,
            "無法自動生成 unitId：已達到最大值 255",
          );
        }
        config.unitId = autoUnitId;
      }
    }
  }

  if (
    config.host &&
    config.port !== undefined &&
    config.unitId !== undefined
  ) {
    const params = [typeCode, config.host, config.port, config.unitId];
    let sql = `SELECT id FROM devices 
      WHERE archived_at IS NULL AND type_code = ? 
      AND config->>'host' = ? 
      AND (config->>'port')::integer = ? 
      AND (config->>'unitId')::integer = ?`;
    if (excludeDeviceId != null) {
      sql += " AND id != ?";
      params.push(excludeDeviceId);
    }
    const existing = await db.query(sql, params);
    if (existing.length > 0) {
      throwApiError(
        C.DEVICE_DUPLICATE_CONNECTION,
        "已存在相同連接配置的設備（相同的 IP、端口和 Unit ID）",
      );
    }
  }
}

// 取得設備列表
async function getDevices(filters = {}) {
  try {
    const {
      type_code,
      group,
      enabled,
      limit = 20,
      offset = 0,
      orderBy = "created_at",
      order = "desc",
    } = filters;

    let query = `
			SELECT 
				d.*,
				dm.name as model_name,
        dm.category_code as model_category_code
			FROM active_devices d
			LEFT JOIN device_models dm ON d.model_id = dm.id
			WHERE 1=1
		`;
    const params = [];

    if (type_code) {
      query += " AND d.type_code = ?";
      params.push(type_code);
    }

    if (group != null && group !== "") {
      query += " AND d.config->>'group' = ?";
      params.push(group);
    }

    if (
      isDeviceEnableFeatureActive() &&
      enabled !== undefined &&
      enabled !== null &&
      enabled !== ""
    ) {
      query += " AND d.enabled = ?";
      params.push(parseEnabledFlag(enabled, true));
    }

    // 排序
    const validOrderBy = ["created_at", "updated_at", "name"];
    const orderByField = validOrderBy.includes(orderBy)
      ? orderBy
      : "created_at";
    const orderDirection = order.toLowerCase() === "asc" ? "ASC" : "DESC";
    query += ` ORDER BY d.${orderByField} ${orderDirection}`;

    // 分頁
    query += " LIMIT ? OFFSET ?";
    params.push(parseInt(limit), parseInt(offset));

    const devices = await db.query(query, params);

    // 取得總數
    let countQuery = `
			SELECT COUNT(*) as total
			FROM active_devices d
			WHERE 1=1
		`;
    const countParams = [];

    if (type_code) {
      countQuery += " AND d.type_code = ?";
      countParams.push(type_code);
    }

    if (group != null && group !== "") {
      countQuery += " AND d.config->>'group' = ?";
      countParams.push(group);
    }

    if (
      isDeviceEnableFeatureActive() &&
      enabled !== undefined &&
      enabled !== null &&
      enabled !== ""
    ) {
      countQuery += " AND d.enabled = ?";
      countParams.push(parseEnabledFlag(enabled, true));
    }

    const countResult = await db.query(countQuery, countParams);
    const total = countResult[0].total;

    // 解析 config JSON（API 列表遮罩密碼）
    const devicesWithConfig = devices.map((device) =>
      toApiDevice(normalizeDeviceRow(device)),
    );

    return {
      devices: devicesWithConfig,
      total: parseInt(total),
      limit: parseInt(limit),
      offset: parseInt(offset),
    };
  } catch (error) {
    rethrowIfApiError(error);
    deviceLogger.error("取得設備列表失敗", {
      error: error?.message || String(error),
      module: "deviceService",
    });
    failDeviceList("取得設備列表失敗", causeDetails(error));
  }
}

// 取得單一設備；forApi=true 時遮罩連線密碼（路由用）
async function getDeviceById(id, { forApi = false } = {}) {
  try {
    const devices = await db.query(
      `
			SELECT 
				d.*,
				dm.name as model_name,
				dm.port as model_port,
        dm.category_code as model_category_code,
				dm.config as model_config
			FROM active_devices d
			LEFT JOIN device_models dm ON d.model_id = dm.id
			WHERE d.id = ?
		`,
      [id],
    );

    if (devices.length === 0) {
      throwApiError(C.DEVICE_NOT_FOUND, "設備不存在");
    }

    const device = normalizeDeviceRow(devices[0]);

    if (device.model_id) {
      device.model = {
        id: device.model_id,
        name: device.model_name,
        port: device.model_port,
        category_code: device.model_category_code,
        config: parseConfig(device.model_config),
      };
    }

    delete device.model_port;
    delete device.model_config;

    return { device: forApi ? toApiDevice(device) : device };
  } catch (error) {
    rethrowIfApiError(error);
    deviceLogger.error("取得設備失敗", {
      id,
      error: error?.message || String(error),
      module: "deviceService",
    });
    failDeviceGet("取得設備失敗", causeDetails(error));
  }
}

// 創建設備
async function createDevice(deviceData, userId) {
  try {
    const { name, type_code, model_id, description, config, enabled } = deviceData;

    // 驗證必填欄位
    if (!name || name.trim().length === 0) {
      throwApiError(C.DEVICE_NAME_REQUIRED, "設備名稱不能為空");
    }

    if (name.length > 100) {
      throwApiError(C.DEVICE_NAME_TOO_LONG, "設備名稱長度不能超過 100 字元");
    }

    const inputTypeCode = normalizeDeviceTypeCode(type_code);
    if (!inputTypeCode) {
      throwApiError(C.DEVICE_TYPE_REQUIRED, "設備類型不能為空");
    }

    if (!config) {
      throwApiError(C.DEVICE_CONFIG_REQUIRED, "設備配置不能為空");
    }

    const typeCode = inputTypeCode;

    // 驗證 model_id 必填
    if (!model_id) {
      throwApiError(C.DEVICE_MODEL_ID_REQUIRED, "設備型號 ID 不能為空");
    }

    // 驗證設備型號是否存在且類型匹配
    const models = await db.query(
      "SELECT id, type_code, category_code, port, unit_id, config FROM active_device_models WHERE id = ?",
      [model_id],
    );
    if (models.length === 0) {
      throwApiError(C.DEVICE_MODEL_NOT_FOUND, "設備型號不存在");
    }

    if (String(models[0].type_code || "") !== typeCode) {
      throwApiError(
        C.DEVICE_MODEL_TYPE_MISMATCH,
        "設備型號的類型與設備類型不匹配",
      );
    }

    const modelPort = models[0].port ?? null;
    const modelUnitId = models[0].unit_id ?? null;
    const modelConfig = parseConfig(models[0].config) || {};
    const modelCategoryCode = models[0].category_code;

    if (typeCode === "controller") {
      ensureControllerHcnetProtocol(config, modelConfig);
    }
    if (typeCode === "video_intercom") {
      applyVideoIntercomModelDefaults(config, modelConfig, modelPort);
    }
    if (typeCode === "camera") {
      applyCameraNvrFlagFromModel(config, modelCategoryCode);
    }
    if (typeCode === "access_control") {
      applySoyalLinkFlagFromModel(config, modelCategoryCode);
    }

    const { featureKey } = licenseQuotaService.resolveDeviceQuotaFeature({
      typeCode,
      categoryCode: modelCategoryCode,
      modelConfig,
      deviceConfig: config,
    });

    // 驗證配置
    validateDeviceConfig(config, typeCode);

    // 驗證 logging 配置（如果提供）
    if (config.logging) {
      const loggingValidation = validateLoggingConfig(config.logging);
      if (!loggingValidation.valid) {
        throwApiError(
          C.DEVICE_LOGGING_CONFIG_INVALID,
          `logging 配置驗證失敗: ${loggingValidation.error}`,
        );
      }
    }

    if (typeCode === "controller") {
      await applyControllerConnectionConfig({
        config,
        modelConfig,
        modelPort,
        modelUnitId,
        typeCode,
      });
    }

    // 對於 sensor (modbus) 類型的設備，處理連接資訊和自動生成 unitId
    if (typeCode === "sensor" && config.protocol === "modbus") {
      if (!config.host) {
        throwApiError(
          C.DEVICE_SENSOR_HOST_REQUIRED,
          "sensor (modbus) 類型需要 host (主機位址)",
        );
      }
      if (config.port === undefined && modelPort === null) {
        throwApiError(
          C.DEVICE_SENSOR_PORT_REQUIRED,
          "sensor (modbus) 類型需要 port (端口)，請在型號或設備中填寫",
        );
      }

      // 設定 port（優先使用 config.port，否則使用 model.port；不再預設 502）
      const finalPort = config.port !== undefined ? config.port : modelPort;
      config.port = finalPort;

      // 使用型號的 unit_id 或自動生成 unitId（如果未提供）
      if (config.unitId === undefined) {
        if (modelUnitId !== null) {
          config.unitId = modelUnitId;
        } else {
          // 查詢相同 host + port 的設備，找出已使用的 unitId
          const existingDevices = await db.query(
            `SELECT config FROM devices 
					WHERE archived_at IS NULL AND type_code = ? 
					AND config->>'protocol' = 'modbus'
					AND config->>'host' = ? 
					AND (config->>'port')::integer = ?`,
            [typeCode, config.host, finalPort],
          );

          // 找出已使用的 unitId
          const usedUnitIds = new Set();
          existingDevices.forEach((device) => {
            const deviceConfig = parseConfig(device.config);
            if (
              deviceConfig &&
              deviceConfig.protocol === "modbus" &&
              deviceConfig.unitId !== undefined
            ) {
              usedUnitIds.add(deviceConfig.unitId);
            }
          });

          // 從 1 開始找第一個未使用的 unitId
          let autoUnitId = 1;
          while (usedUnitIds.has(autoUnitId) && autoUnitId <= 255) {
            autoUnitId++;
          }

          if (autoUnitId > 255) {
            throwApiError(
              C.DEVICE_UNIT_ID_EXHAUSTED,
              "無法自動生成 unitId：已達到最大值 255",
            );
          }

          config.unitId = autoUnitId;
        }
      }

      // 檢查是否已有相同連接配置的設備（host + port + unitId）
      const existing = await db.query(
        `SELECT id FROM devices 
				WHERE archived_at IS NULL AND type_code = ? 
				AND config->>'protocol' = 'modbus'
				AND config->>'host' = ? 
				AND (config->>'port')::integer = ? 
				AND (config->>'unitId')::integer = ?`,
        [typeCode, config.host, finalPort, config.unitId],
      );

      if (existing.length > 0) {
        throwApiError(
          C.DEVICE_DUPLICATE_CONNECTION,
          "已存在相同連接配置的設備（相同的 IP、端口和 Unit ID）",
        );
      }
    }

    // 建立設備（正式環境一律啟用）；連線密碼加密後入庫
    const enabledFlag = isDeviceEnableFeatureActive()
      ? parseEnabledFlag(enabled, true)
      : true;
    const sealedConfig = sealDeviceConfigForStorage(config);
    // 額度檢查與 INSERT 在同一額度範圍鎖內，避免並行建立超過上限
    const result = await licenseQuotaService.runWithDeviceQuota(
      { featureKey, deviceConfig: config, modelConfig },
      () =>
        db.query(
          "INSERT INTO devices (name, type_code, model_id, description, config, enabled, created_by) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
          [
            name.trim(),
            typeCode,
            model_id,
            description || null,
            stringifyConfig(sealedConfig),
            enabledFlag,
            userId || null,
          ],
        ),
    );

    // 取得建立的設備
    const deviceResult = await getDeviceById(result[0].id);
    invalidateDeviceLoggingConfig(result[0].id);

    // 攝影機：自動套用到 MediaMTX（立即更新 + 產生 generated 檔供下次啟動）
    try {
      if (String(deviceResult?.device?.type_code || "").toLowerCase() === "camera") {
        const cat = String(
          deviceResult?.device?.model_category_code ||
            deviceResult?.device?.model?.category_code ||
            "",
        );
        if (cat === "fire_detection") {
          await mediaMTXConfigSyncService.syncFireDetectionPaths(
            deviceResult.device.id,
            deviceResult.device.config,
          );
        } else {
          const rtspUrl = String(deviceResult?.device?.config?.rtsp_url || "").trim();
          if (rtspUrl) {
            await mediaMTXConfigSyncService.syncSingleCameraPath(
              deviceResult.device.id,
              rtspUrl,
            );
          }
        }
        await mediaMTXConfigSyncService.generateConfigFile();
      }
    } catch (e) {
      deviceLogger.warn("同步 MediaMTX 失敗（createDevice）", {
        deviceId: deviceResult?.device?.id,
        error: e?.message || String(e),
        module: "deviceService",
      });
    }

    // 推送 WebSocket 事件：設備創建
    const apiDevice = toApiDevice(deviceResult.device);
    websocketService.emitDeviceCreated({
      device: apiDevice,
      userId,
    });

    if (String(deviceResult?.device?.type_code || "") === "access_control") {
      try {
        const { soyalPollerService } = require("../accessControl/soyal");
        await soyalPollerService.reconcile();
      } catch (e) {
        deviceLogger.warn("701 poller reconcile 失敗（createDevice）", {
          deviceId: deviceResult?.device?.id,
          error: e?.message || String(e),
          module: "deviceService",
        });
      }
    }

    if (String(deviceResult?.device?.type_code || "") === "video_intercom") {
      try {
        const licenseRuntimeService = require("../license/licenseRuntimeService");
        await licenseRuntimeService.reconcileIntercomArmingAfterDeviceChange();
      } catch (e) {
        deviceLogger.warn("對講佈防 reconcile 失敗（createDevice）", {
          deviceId: deviceResult?.device?.id,
          error: e?.message || String(e),
        });
      }
    }

    if (
      String(deviceResult?.device?.type_code || "") === "camera" &&
      isFireDetectionCategory(deviceResult?.device?.model_category_code)
    ) {
      scheduleThermalSubscribeRefresh("createDevice");
    }

    return { ...deviceResult, device: apiDevice };
  } catch (error) {
    rethrowIfApiError(error);
    deviceLogger.error("創建設備失敗", {
      error: error?.message || String(error),
      module: "deviceService",
    });
    failDeviceCreate("創建設備失敗", causeDetails(error));
  }
}

// 更新設備
async function updateDevice(id, deviceData, userId) {
  try {
    const { name, model_id, description, type_code, enabled } = deviceData;
    let { config } = deviceData;

    // 檢查設備是否存在（帶型號分類，供火災檢測訂閱刷新判斷）
    const existing = await db.query(
      `
      SELECT d.*, dm.category_code AS model_category_code
      FROM active_devices d
      LEFT JOIN device_models dm ON dm.id = d.model_id
      WHERE d.id = ?
      LIMIT 1
      `,
      [id],
    );
    if (existing.length === 0) {
      throwApiError(C.DEVICE_NOT_FOUND, "設備不存在");
    }

    const existingDevice = existing[0];
    const prevEnabled = parseEnabledFlag(existingDevice.enabled, true);

    // 構建更新欄位
    const updates = [];
    const params = [];

    if (name !== undefined) {
      if (name.trim().length === 0) {
        throwApiError(C.DEVICE_NAME_REQUIRED, "設備名稱不能為空");
      }
      if (name.length > 100) {
        throwApiError(C.DEVICE_NAME_TOO_LONG, "設備名稱長度不能超過 100 字元");
      }
      updates.push("name = ?");
      params.push(name.trim());
    }

    if (type_code !== undefined) {
      const normalized = normalizeDeviceTypeCode(type_code);
      if (!normalized) {
        throwApiError(C.DEVICE_TYPE_INVALID, "設備類型代碼不正確");
      }
      updates.push("type_code = ?");
      params.push(normalized);
    }

    if (model_id !== undefined) {
      // model_id 現在是必填的，不能為 null
      if (!model_id) {
        throwApiError(C.DEVICE_MODEL_ID_REQUIRED, "設備型號 ID 不能為空");
      }

      // 驗證設備型號是否存在
      const models = await db.query(
        "SELECT id, type_code, port, unit_id FROM active_device_models WHERE id = ?",
        [model_id],
      );
      if (models.length === 0) {
        throwApiError(C.DEVICE_MODEL_NOT_FOUND, "設備型號不存在");
      }

      // 驗證類型匹配
      const currentTypeCode =
        normalizeDeviceTypeCode(type_code) || String(existingDevice.type_code || "");
      if (String(models[0].type_code || "") !== String(currentTypeCode || "")) {
        throwApiError(
          C.DEVICE_MODEL_TYPE_MISMATCH,
          "設備型號的類型與設備類型不匹配",
        );
      }

      updates.push("model_id = ?");
      params.push(model_id);
    }

    if (description !== undefined) {
      updates.push("description = ?");
      params.push(description || null);
    }

    if (enabled !== undefined && isDeviceEnableFeatureActive()) {
      updates.push("enabled = ?");
      params.push(parseEnabledFlag(enabled, true));
    }

    /** config 變更時的額度檢查參數；與 UPDATE 同一額度範圍鎖內執行 */
    let quotaCheck = null;

    if (config !== undefined) {
      // 取得當前或新的類型代碼
      const typeCode =
        normalizeDeviceTypeCode(type_code) || String(existingDevice.type_code || "");

      const existingConfig = parseConfig(existingDevice.config);
      // 密碼留空＝沿用既有密文
      config = mergeDeviceConfigPassword(config, existingConfig);
      const finalModelId =
        model_id !== undefined ? model_id : existingDevice.model_id;

      let modelPort = null;
      let modelUnitId = null;
      let modelConfig = {};
      let modelCategoryCode = null;
      if (finalModelId) {
        const models = await db.query(
          "SELECT port, unit_id, config, category_code FROM active_device_models WHERE id = ?",
          [finalModelId],
        );
        if (models.length > 0) {
          modelPort = models[0].port ?? null;
          modelUnitId = models[0].unit_id ?? null;
          modelConfig = parseConfig(models[0].config) || {};
          modelCategoryCode = models[0].category_code;
        }
      }

      if (typeCode === "controller") {
        ensureControllerHcnetProtocol(config, modelConfig);
      }
      if (typeCode === "video_intercom") {
        applyVideoIntercomModelDefaults(config, modelConfig, modelPort);
      }
      if (typeCode === "camera") {
        applyCameraNvrFlagFromModel(config, modelCategoryCode);
      }
      if (typeCode === "access_control") {
        applySoyalLinkFlagFromModel(config, modelCategoryCode);
      }

      const { featureKey } = licenseQuotaService.resolveDeviceQuotaFeature({
        typeCode,
        categoryCode: modelCategoryCode,
        modelConfig,
        deviceConfig: config,
      });
      quotaCheck = {
        featureKey,
        deviceConfig: config,
        modelConfig,
        excludeDeviceId: id,
      };

      // 驗證配置
      validateDeviceConfig(config, typeCode);

      // 驗證 logging 配置（如果提供）
      if (config.logging) {
        const loggingValidation = validateLoggingConfig(config.logging);
        if (!loggingValidation.valid) {
          throwApiError(
            C.DEVICE_LOGGING_CONFIG_INVALID,
            `logging 配置驗證失敗: ${loggingValidation.error}`,
          );
        }
      }

      if (typeCode === "controller") {
        await applyControllerConnectionConfig({
          config,
          modelConfig,
          modelPort,
          modelUnitId,
          typeCode,
          existingConfig,
          excludeDeviceId: id,
        });
      }

      // 對於 sensor (modbus) 類型的設備，處理連接資訊和自動生成 unitId
      if (typeCode === "sensor" && config.protocol === "modbus") {
        // 設定 port（優先 config → model → 現有；不再預設 502）
        const finalPort =
          config.port !== undefined
            ? config.port
            : (modelPort ?? existingConfig?.port);
        config.port = finalPort;

        // 使用型號的 unit_id 或自動生成 unitId（如果未提供）
        if (config.unitId === undefined) {
          if (modelUnitId !== null) {
            config.unitId = modelUnitId;
          } else {
            const finalHost = config.host || existingConfig?.host;

            if (finalHost && finalPort) {
              // 查詢相同 host + port 的設備，找出已使用的 unitId（排除當前設備）
              const existingDevices = await db.query(
                `SELECT config FROM devices 
							WHERE archived_at IS NULL AND type_code = ? 
							AND id != ?
							AND config->>'protocol' = 'modbus'
							AND config->>'host' = ? 
							AND (config->>'port')::integer = ?`,
                [typeCode, id, finalHost, finalPort],
              );

              // 找出已使用的 unitId
              const usedUnitIds = new Set();
              existingDevices.forEach((device) => {
                const deviceConfig = parseConfig(device.config);
                if (
                  deviceConfig &&
                  deviceConfig.protocol === "modbus" &&
                  deviceConfig.unitId !== undefined
                ) {
                  usedUnitIds.add(deviceConfig.unitId);
                }
              });

              // 如果現有設備有 unitId，優先使用
              if (
                existingConfig &&
                existingConfig.protocol === "modbus" &&
                existingConfig.unitId !== undefined
              ) {
                if (!usedUnitIds.has(existingConfig.unitId)) {
                  config.unitId = existingConfig.unitId;
                } else {
                  // 現有的 unitId 已被使用，找新的
                  let autoUnitId = 1;
                  while (usedUnitIds.has(autoUnitId) && autoUnitId <= 255) {
                    autoUnitId++;
                  }
                  if (autoUnitId > 255) {
                    throwApiError(
                      C.DEVICE_UNIT_ID_EXHAUSTED,
                      "無法自動生成 unitId：已達到最大值 255",
                    );
                  }
                  config.unitId = autoUnitId;
                }
              } else {
                // 從 1 開始找第一個未使用的 unitId
                let autoUnitId = 1;
                while (usedUnitIds.has(autoUnitId) && autoUnitId <= 255) {
                  autoUnitId++;
                }
                if (autoUnitId > 255) {
                  throwApiError(
                    C.DEVICE_UNIT_ID_EXHAUSTED,
                    "無法自動生成 unitId：已達到最大值 255",
                  );
                }
                config.unitId = autoUnitId;
              }
            }
          }
        }

        // 檢查是否已有相同連接配置的設備（host + port + unitId，排除當前設備）
        if (
          config.host &&
          config.port !== undefined &&
          config.unitId !== undefined
        ) {
          const existing = await db.query(
            `SELECT id FROM devices 
						WHERE archived_at IS NULL AND type_code = ? 
						AND id != ?
						AND config->>'host' = ? 
						AND (config->>'port')::integer = ? 
						AND (config->>'unitId')::integer = ?`,
            [typeCode, id, config.host, config.port, config.unitId],
          );

          if (existing.length > 0) {
            throwApiError(
              C.DEVICE_DUPLICATE_CONNECTION,
              "已存在相同連接配置的設備（相同的 IP、端口和 Unit ID）",
            );
          }
        }
      }

      updates.push("config = ?");
      params.push(stringifyConfig(sealDeviceConfigForStorage(config, existingConfig?.password)));
    }

    if (updates.length === 0) {
      throwApiError(C.DEVICE_UPDATE_NO_FIELDS, "沒有提供要更新的欄位");
    }

    params.push(id);

    await licenseQuotaService.runWithDeviceQuota(quotaCheck || {}, () =>
      db.query(
        `UPDATE active_devices SET ${updates.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        params,
      ),
    );

    invalidateDeviceLoggingConfig(id);

    // 取得更新後的設備
    const updatedDevice = await getDeviceById(id);

    // 攝影機：若 rtsp_url 變更，立即同步到 MediaMTX + 更新 generated 檔
    try {
      if (String(updatedDevice?.device?.type_code || "").toLowerCase() === "camera") {
        const cat = String(
          updatedDevice?.device?.model_category_code ||
            updatedDevice?.device?.model?.category_code ||
            "",
        );
        if (cat === "fire_detection") {
          await mediaMTXConfigSyncService.syncFireDetectionPaths(
            updatedDevice.device.id,
            updatedDevice.device.config,
          );
        } else {
          const rtspUrl = String(updatedDevice?.device?.config?.rtsp_url || "").trim();
          if (rtspUrl) {
            await mediaMTXConfigSyncService.syncSingleCameraPath(
              updatedDevice.device.id,
              rtspUrl,
            );
          }
        }
        await mediaMTXConfigSyncService.generateConfigFile();
      }
    } catch (e) {
      deviceLogger.warn("同步 MediaMTX 失敗（updateDevice）", {
        deviceId: updatedDevice?.device?.id,
        error: e?.message || String(e),
        module: "deviceService",
      });
    }

    // 構建變更的欄位列表
    const changes = {};
    const fields = { name, type_code, model_id, description, config, enabled };
    Object.keys(fields).forEach((key) => {
      if (fields[key] !== undefined) {
        changes[key] = true;
      }
    });

    // 推送設備更新事件（包含所有變更）
    const apiDevice = toApiDevice(updatedDevice.device);
    websocketService.emitDeviceUpdated({
      device: apiDevice,
      changes,
      userId,
    });

    const nextEnabled = parseEnabledFlag(updatedDevice?.device?.enabled, true);
    const enabledChanged =
      enabled !== undefined && prevEnabled !== nextEnabled;

    if (enabledChanged) {
      await reconcileAfterDeviceEnabledChange(id, nextEnabled, userId);
    } else if (
      String(updatedDevice?.device?.type_code || "") === "video_intercom" ||
      String(existingDevice?.type_code || "") === "video_intercom"
    ) {
      try {
        const licenseRuntimeService = require("../license/licenseRuntimeService");
        await licenseRuntimeService.reconcileIntercomArmingAfterDeviceChange();
      } catch (e) {
        deviceLogger.warn("對講佈防 reconcile 失敗（updateDevice）", {
          deviceId: updatedDevice?.device?.id,
          error: e?.message || String(e),
        });
      }
    }

    if (
      String(updatedDevice?.device?.type_code || "") === "access_control" ||
      String(existingDevice?.type_code || "") === "access_control"
    ) {
      try {
        const { soyalPollerService } = require("../accessControl/soyal");
        await soyalPollerService.reconcile();
      } catch (e) {
        deviceLogger.warn("701 poller reconcile 失敗（updateDevice）", {
          deviceId: updatedDevice?.device?.id,
          error: e?.message || String(e),
        });
      }
    }

    if (
      (String(updatedDevice?.device?.type_code || "") === "camera" &&
        isFireDetectionCategory(updatedDevice?.device?.model_category_code)) ||
      (String(existingDevice?.type_code || "") === "camera" &&
        isFireDetectionCategory(existingDevice?.model_category_code))
    ) {
      scheduleThermalSubscribeRefresh("updateDevice");
    }

    return { ...updatedDevice, device: apiDevice };
  } catch (error) {
    rethrowIfApiError(error);
    deviceLogger.error("更新設備失敗", {
      id,
      error: error?.message || String(error),
      module: "deviceService",
    });
    failDeviceUpdate("更新設備失敗", causeDetails(error));
  }
}

// 刪除設備
async function deleteDevice(id, userId = null) {
  try {
    // 檢查設備是否存在
    const devices = await db.query(
      `
      SELECT d.id, d.type_code, d.config, dm.category_code AS model_category_code
      FROM active_devices d
      LEFT JOIN device_models dm ON dm.id = d.model_id
      WHERE d.id = ?
      LIMIT 1
      `,
      [id]
    );
    if (devices.length === 0) {
      throwApiError(C.DEVICE_NOT_FOUND, "設備不存在");
    }

    const isCamera = String(devices[0]?.type_code || "").toLowerCase() === "camera";
    const isFireDetectionCamera =
      isCamera && isFireDetectionCategory(devices[0]?.model_category_code);
    const isVideoIntercom = String(devices[0]?.type_code || "") === "video_intercom";
    const isAccessControl = String(devices[0]?.type_code || "") === "access_control";

    const archived = await db.query(
      "UPDATE devices SET archived_at = CURRENT_TIMESTAMP WHERE id = ? AND archived_at IS NULL RETURNING id",
      [id],
    );
    if (!archived.length) throwApiError(C.DEVICE_NOT_FOUND, "設備不存在");
    invalidateDeviceLoggingConfig(id);
    await reconcileAfterDeviceEnabledChange(id, false, userId);

    if (isCamera) {
      const results = await Promise.allSettled([
        mediaMTXConfigSyncService.generateConfigFile(),
        mediaMTXService.removeDevicePaths(id, { isNvr: parseConfig(devices[0].config)?.is_nvr === true }),
      ]);
      for (const result of results) {
        if (result.status !== "rejected") continue;
        deviceLogger.warn("同步 MediaMTX 失敗（deleteDevice）", {
          deviceId: id,
          error: result.reason?.message || String(result.reason),
          module: "deviceService",
        });
      }
    }

    if (isAccessControl) {
      try {
        const { soyalPollerService } = require("../accessControl/soyal");
        await soyalPollerService.reconcile();
      } catch (e) {
        deviceLogger.warn("701 poller reconcile 失敗（deleteDevice）", {
          deviceId: id,
          error: e?.message || String(e),
        });
      }
    }

    if (isVideoIntercom) {
      try {
        const licenseRuntimeService = require("../license/licenseRuntimeService");
        await licenseRuntimeService.reconcileIntercomArmingAfterDeviceChange();
      } catch (e) {
        deviceLogger.warn("對講佈防 reconcile 失敗（deleteDevice）", {
          deviceId: id,
          error: e?.message || String(e),
        });
      }
    }

    if (isFireDetectionCamera) {
      scheduleThermalSubscribeRefresh("deleteDevice");
    }

    websocketService.emitDeviceDeleted({
      deviceId: id,
      userId,
    });

    return { message: "設備已刪除" };
  } catch (error) {
    rethrowIfApiError(error);
    deviceLogger.error("刪除設備失敗", {
      id,
      error: error?.message || String(error),
      module: "deviceService",
    });
    failDeviceDelete("刪除設備失敗", causeDetails(error));
  }
}

// 取得攝影機群組列表（不重複，供篩選下拉使用）
async function getCameraGroups() {
  try {
    const query = `
      SELECT DISTINCT d.config->>'group' AS group_name
      FROM active_devices d
      WHERE d.type_code = ?
        AND d.config->>'group' IS NOT NULL
        AND TRIM(d.config->>'group') != ''
      ORDER BY 1
    `;
    const rows = await db.query(query, ["camera"]);
    return rows.map((r) => r.group_name).filter(Boolean);
  } catch (error) {
    rethrowIfApiError(error);
    deviceLogger.error("取得攝影機群組失敗", {
      error: error?.message || String(error),
      module: "deviceService",
    });
    throwApiError(C.DEVICE_CAMERA_GROUPS_FAILED, "取得攝影機群組失敗", {
      statusCode: 500,
      details: causeDetails(error),
    });
  }
}

module.exports = {
  getDevices,
  getCameraGroups,
  getDeviceById,
  createDevice,
  updateDevice,
  deleteDevice,
};
