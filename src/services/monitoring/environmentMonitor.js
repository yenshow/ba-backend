/**
 * 環境系統監控任務
 * 定期檢查所有環境位置的感測器設備狀態
 */

const db = require("../../database/db");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const modbusBatchService = require("../devices/modbusBatchService");
const systemAlert = require("../alerts/systemAlertHelper");
const websocketService = require("../websocket/websocketService");
const alertRuleService = require("../alerts/alertRuleService");
const alertService = require("../alerts/alertService");
const deviceLoggingConfig = require("../devices/deviceLoggingConfig");
const environmentReadingsService = require("../environment/environmentReadingsService");
const deviceReadingSnapshotCache = require("../environment/deviceReadingSnapshotCache");
const {
  computeDerivedMetrics,
} = require("../environment/environmentDerivedMetrics");
const logger = require("../../utils/logger");
const {
  ENVIRONMENT_RAW_WRITE_INTERVAL_MS: RAW_WRITE_INTERVAL_MS,
} = require("../../config/realtimeTiming");
const { sqlAndEnabled } = require("../devices/deviceEnabledFilter");

// 追蹤上次的設備狀態，只在狀態改變時才推送 WebSocket 事件（優化：減少不必要的推送）
const lastDeviceStatus = new Map(); // key: `${system}:${sourceId}`, value: 'online' | 'offline'

const lastRawWriteByLocation = new Map(); // key: location_id, value: timestamp

/** 依 register_type 分組讀取 Modbus（FC01～FC04），合併為 deviceValues */
async function readValuesByRegisterType(enabledValues, deviceConfig) {
  const deviceValues = {};
  const registerTypes = [
    { type: "holding", batchType: "holding" },
    { type: "input", batchType: "input" },
    { type: "coils", batchType: "coil" },
    { type: "discrete", batchType: "discrete" },
  ];

  for (const { type: registerType, batchType } of registerTypes) {
    const group = enabledValues.filter(
      (v) => (v.register_type || "holding") === registerType,
    );
    if (group.length === 0) continue;

    let minAddress = group[0].address;
    let maxAddress = group[0].address + (group[0].length || 1);
    for (const vc of group) {
      const endAddr = vc.address + (vc.length || 1);
      minAddress = Math.min(minAddress, vc.address);
      maxAddress = Math.max(maxAddress, endAddr);
    }
    const readLength = maxAddress - minAddress;
    if (readLength <= 0) continue;

    let modbusData;
    try {
      const results = await modbusBatchService.batchRead([
        {
          host: deviceConfig.host,
          port: deviceConfig.port,
          unitId: deviceConfig.unitId,
          registerType: batchType,
          address: minAddress,
          length: readLength,
          meta: { registerType },
        },
      ]);
      const first = results?.[0];
      if (!first || first.ok !== true) {
        throwApiError(C.MONITOR_MODBUS_READ_FAILED, first?.error || "讀取失敗");
      }
      modbusData = first.data;
    } catch (err) {
      if (err.code === C.MODBUS_BUSY) throw err;
      logger.warn(`environmentMonitor: 讀取 ${registerType} 失敗`, {
        error: err.message,
        minAddress,
        readLength,
      });
      continue;
    }

    for (const valueConfig of group) {
      const relativeAddress = valueConfig.address - minAddress;
      const rawValue =
        Array.isArray(modbusData) &&
        relativeAddress >= 0 &&
        relativeAddress < modbusData.length
          ? valueConfig.length === 1
            ? modbusData[relativeAddress]
            : modbusData.slice(
                relativeAddress,
                relativeAddress + (valueConfig.length || 1),
              )
          : null;

      if (rawValue !== null && rawValue !== undefined) {
        const convertedValue = deviceLoggingConfig.applyConversion(
          rawValue,
          valueConfig.conversion,
          valueConfig.dataType || "uint16",
        );
        deviceValues[valueConfig.name] = {
          value: convertedValue,
          unit: valueConfig.conversion?.unit || null,
        };
      }
    }
  }

  return deviceValues;
}

/**
 * 檢查環境位置的感測器狀態（支援一地點多台設備 device_ids）
 */
async function checkEnvironmentLocations() {
  try {
    // 取得所有環境監測地點（含 system_config，不 join devices）
    const rows = await db.query(`
			SELECT 
				l.id as location_id,
				l.name as location_name,
				l.zone_id,
				z.name as zone_name,
				ls.id as system_id,
				ls.system_config
			FROM active_locations l
			INNER JOIN active_zones z ON l.zone_id = z.id
			INNER JOIN active_location_systems ls ON l.id = ls.location_id
			WHERE ls.system_type = 'environment'
		`);

    // 解析 system_config，展開為 (location, device_id) 清單
    const locationDevicePairs = [];
    const allDeviceIds = new Set();
    for (const row of rows) {
      const config =
        typeof row.system_config === "string"
          ? JSON.parse(row.system_config || "{}")
          : row.system_config || {};
      const deviceIds = Array.isArray(config.device_ids)
        ? config.device_ids
            .map((id) => parseInt(id, 10))
            .filter((n) => !Number.isNaN(n))
        : [];
      for (const deviceId of deviceIds) {
        if (Number.isNaN(deviceId)) continue;
        allDeviceIds.add(deviceId);
        locationDevicePairs.push({
          location_id: row.location_id,
          location_name: row.location_name,
          zone_id: row.zone_id,
          zone_name: row.zone_name,
          system_id: row.system_id,
          device_id: deviceId,
        });
      }
    }

    if (locationDevicePairs.length === 0) {
      return;
    }

    // 一次查詢所有設備的 config 與 type
    const deviceIdList = Array.from(allDeviceIds);
    const devices =
      deviceIdList.length === 0
        ? []
        : await db.query(
            `SELECT d.id, d.config as device_config
             FROM active_devices d
             WHERE d.id = ANY($1::int[])
               AND d.type_code = 'sensor'
               AND d.config->>'protocol' = 'modbus'
               ${sqlAndEnabled("d.enabled")}`,
            [deviceIdList],
          );
    const deviceConfigMap = new Map(
      devices.map((d) => [d.id, d.device_config]),
    );

    const locations = locationDevicePairs
      .map((pair) => {
        const deviceConfig = deviceConfigMap.get(pair.device_id);
        if (!deviceConfig) return null;
        return {
          ...pair,
          device_config: deviceConfig,
        };
      })
      .filter(Boolean);

    if (locations.length === 0) {
      return;
    }

    let successCount = 0;
    let failCount = 0;
    const failures = [];

    // 併發控制由 modbusClient（全域 limiter）統一處理
    const checkPromises = locations.map(async (location) => {
      try {
        const deviceConfigRaw =
          typeof location.device_config === "string"
            ? JSON.parse(location.device_config)
            : location.device_config;

        if (!deviceConfigRaw.host || !deviceConfigRaw.port) {
          return {
            systemId: location.system_id,
            locationId: location.location_id,
            success: false,
            reason: "配置不完整",
          };
        }

        const deviceConfig = {
          host: deviceConfigRaw.host,
          port: deviceConfigRaw.port,
          unitId: deviceConfigRaw.unitId || 1,
        };

        // 嘗試讀取第一個保持寄存器（地址 0）來檢查設備狀態
        // 這是一個輕量級的檢查，不會讀取大量數據
        {
          const results = await modbusBatchService.batchRead([
            {
              host: deviceConfig.host,
              port: deviceConfig.port,
              unitId: deviceConfig.unitId,
              registerType: "holding",
              address: 0,
              length: 1,
              meta: { health: true, systemId: location.system_id },
            },
          ]);
          const first = results?.[0];
          if (!first || first.ok !== true) {
            throwApiError(C.MONITOR_MODBUS_READ_FAILED, first?.error || "設備離線");
          }
        }

        await systemAlert.syncLocationSnapshotReadResult(
          "environment",
          location.system_id,
          true,
        );

        // 記錄設備數值（如果設備配置了 logging）
        let sensorDataForThreshold = null;
        const deviceId = location.device_id
          ? parseInt(location.device_id)
          : null;
        if (deviceId) {
          try {
            const loggingConfig =
              await deviceLoggingConfig.getDeviceLoggingConfig(deviceId);

            if (
              loggingConfig.enabled &&
              loggingConfig.values &&
              loggingConfig.values.length > 0
            ) {
              const enabledValues = loggingConfig.values.filter(
                (v) => v.enabled,
              );
              const deviceValues = await readValuesByRegisterType(
                enabledValues,
                deviceConfig,
              );

              if (Object.keys(deviceValues).length > 0) {
                const data = {};
                for (const [name, obj] of Object.entries(deviceValues)) {
                  data[name] = obj?.value ?? null;
                }
                const dataRounded =
                  environmentReadingsService.roundDataToOneDecimal(data);
                const derived = { ...dataRounded, ...computeDerivedMetrics(dataRounded) };
                sensorDataForThreshold = derived;
                const ts = new Date().toISOString();
                const now = Date.now();
                const rawKey = `${location.location_id}:${deviceId}`;
                const lastWrite = lastRawWriteByLocation.get(rawKey);
                const shouldWriteRaw =
                  lastWrite === undefined ||
                  now - lastWrite >= RAW_WRITE_INTERVAL_MS;
                if (shouldWriteRaw) {
                  environmentReadingsService
                    .saveReading({
                      locationId: location.location_id,
                      sourceId: location.system_id,
                      deviceId: deviceId,
                      data,
                    })
                    .then(() => {
                      lastRawWriteByLocation.set(rawKey, now);
                    })
                    .catch((error) => {
                      logger.error(
                        `記錄環境讀數失敗 (locationId: ${location.location_id})`,
                        {
                          error: error.message,
                          locationId: location.location_id,
                          module: "environmentMonitor",
                        },
                      );
                    });
                }
                const readingChanged =
                  deviceReadingSnapshotCache.hasReadingChanged(deviceId, {
                    data: derived,
                    status: "online",
                  });
                deviceReadingSnapshotCache.setDeviceReading(deviceId, {
                  recordedAt: ts,
                  data: derived,
                  status: "online",
                });
                if (readingChanged) {
                  websocketService.emitEnvironmentReading({
                    locationId: location.location_id,
                    recordedAt: ts,
                    data: derived,
                    devices: [{ deviceId, status: "online" }],
                  });
                }
              }
            }
          } catch (logError) {
            // 記錄失敗不影響監控流程
            logger.error(`記錄設備數值失敗 (deviceId: ${deviceId})`, {
              error: logError.message,
              deviceId,
              module: "environmentMonitor",
            });
          }
        }

        // 讀取成功後，檢查閾值（僅在設備連接正常時）
        // 優先用「本次即時讀取」資料；若無（例如 logging 未啟用），再回退用 environment_readings
        try {
          if (!deviceId) {
            return {
              systemId: location.system_id,
              locationId: location.location_id,
              success: true,
            };
          }

          if (sensorDataForThreshold) {
            await checkAndResolveThresholds(
              location.system_id,
              sensorDataForThreshold,
              {
                name: location.location_name,
                zone_name: location.zone_name,
                locationId: location.location_id,
                zoneId: location.zone_id,
                systemId: location.system_id,
              },
            );
          } else {
            const latestReading = await db.query(
              `SELECT data
               FROM environment_readings
               WHERE location_id = $1
                 AND recorded_at >= NOW() - INTERVAL '10 minutes'
               ORDER BY recorded_at DESC
               LIMIT 1`,
              [location.location_id],
            );

            if (
              latestReading &&
              latestReading.length > 0 &&
              latestReading[0].data
            ) {
              const sensorData =
                typeof latestReading[0].data === "object"
                  ? latestReading[0].data
                  : JSON.parse(latestReading[0].data || "{}");

              logger.debug(
                `位置 ${location.location_id} (${location.location_name}) 感測器數據`,
                {
                  locationId: location.location_id,
                  locationName: location.location_name,
                  sensorData,
                  module: "environmentMonitor",
                },
              );

              // 檢查閾值並自動解決恢復正常的警報（使用 location_systems.id）
              await checkAndResolveThresholds(location.system_id, sensorData, {
                name: location.location_name,
                zone_name: location.zone_name,
                locationId: location.location_id,
                zoneId: location.zone_id,
                systemId: location.system_id,
              });
            }
          }
        } catch (thresholdError) {
          // 閾值檢查失敗不影響連線檢查結果
          logger.error(`檢查位置 ${location.location_id} 閾值失敗`, {
            error: thresholdError.message,
            locationId: location.location_id,
            module: "environmentMonitor",
          });
        }

        return {
          systemId: location.system_id,
          locationId: location.location_id,
          success: true,
        };
      } catch (error) {
        if (error.code === C.MODBUS_BUSY) return { deferred: true };
        // 讀取失敗，記錄錯誤（不檢查閾值）（批次模式：跳過即時推送）
        // 使用 location_systems.id 作為 source_id
        const errorMessage = error.message || "無法讀取感測器資料";
        await systemAlert.syncLocationSnapshotReadResult(
          "environment",
          location.system_id,
          false,
          errorMessage,
        );

        const failedDeviceId = location.device_id
          ? parseInt(location.device_id, 10)
          : null;
        if (Number.isFinite(failedDeviceId)) {
          const failedAt = new Date().toISOString();
          const readingChanged =
            deviceReadingSnapshotCache.hasReadingChanged(failedDeviceId, {
              data: {},
              status: "offline",
            });
          deviceReadingSnapshotCache.setDeviceReading(failedDeviceId, {
            recordedAt: failedAt,
            data: {},
            status: "offline",
          });
          if (readingChanged) {
            websocketService.emitEnvironmentReading({
              locationId: location.location_id,
              recordedAt: failedAt,
              data: {},
              devices: [{ deviceId: failedDeviceId, status: "offline" }],
            });
          }
        }

        return {
          systemId: location.system_id,
          locationId: location.location_id,
          success: false,
          reason: errorMessage,
        };
      }
    });

    const results = await Promise.allSettled(checkPromises);

    // 計數：每個 (location, device) 的成敗
    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        if (result.value.deferred) return;
        if (result.value.success) successCount++;
        else {
          failCount++;
          const location = locations[index];
          if (location) {
            failures.push({
              locationId: location.location_id,
              locationName: location.location_name,
              deviceId: location.device_id,
              reason: result.value.reason || "讀取失敗",
            });
          }
        }
      } else {
        failCount++;
        const location = locations[index];
        if (location) {
          failures.push({
            locationId: location.location_id,
            locationName: location.location_name,
            deviceId: location.device_id,
            reason: result.reason?.message || String(result.reason),
          });
          logger.error("檢查位置失敗 (Promise rejected)", {
            error: result.reason?.message || result.reason,
            locationId: location.location_id,
            deviceId: location.device_id,
            module: "environmentMonitor",
          });
        }
      }
    });

    // 依 system_id 彙總：該地點只要有一台設備成功即視為 online
    const systemSuccess = new Map();
    const deferredSystems = new Set();
    results.forEach((result, index) => {
      if (result.status !== "fulfilled") return;
      const loc = locations[index];
      if (!loc) return;
      const sid = loc.system_id;
      if (result.value.deferred) {
        deferredSystems.add(sid);
        return;
      }
      const ok = result.value.success;
      if (!systemSuccess.has(sid)) systemSuccess.set(sid, false);
      if (ok) systemSuccess.set(sid, true);
    });

    const statusUpdates = [];
    systemSuccess.forEach((anySuccess, systemId) => {
      if (!anySuccess && deferredSystems.has(systemId)) return;
      const currentStatus = anySuccess ? "online" : "offline";
      const key = `environment:${systemId}`;
      const lastStatus = lastDeviceStatus.get(key);
      if (lastStatus !== currentStatus) {
        lastDeviceStatus.set(key, currentStatus);
        const loc = locations.find((l) => l.system_id === systemId);
        statusUpdates.push({
          system: "environment",
          sourceId: systemId,
          deviceId: loc?.device_id ?? null,
          status: currentStatus,
        });
      }
    });

    // 批次推送設備狀態更新（只推送狀態改變的設備）
    if (statusUpdates.length > 0) {
      websocketService.emitBatchDeviceStatus(statusUpdates);
    }

    const hasMeaningfulChange = statusUpdates.length > 0 || failCount > 0;
    const summary = `檢查完成: 成功 ${successCount} 個，失敗 ${failCount} 個`;
    const meta = {
      successCount,
      failCount,
      statusUpdates: statusUpdates.length,
      module: "environmentMonitor",
      ...(failures.length > 0 ? { failures } : {}),
    };
    if (!hasMeaningfulChange) {
      logger.debug(summary, { successCount, failCount, module: "environmentMonitor" });
      return;
    }
    if (failCount > 0) {
      logger.warn(summary, meta);
      return;
    }
    logger.info(summary, meta);
  } catch (error) {
    logger.error("檢查環境位置失敗", {
      error,
      module: "environmentMonitor",
    });
    // 不重新拋出錯誤，由 backgroundMonitor 統一處理
  }
}

async function checkAndResolveThresholds(systemId, sensorData, locationInfo) {
  const source = alertService.ALERT_SOURCES.ENVIRONMENT;
  const alertType = "threshold";
  try {
    const rules = await alertRuleService.getThresholdRules(source);
    const scope = {
      systemId: Number(locationInfo?.systemId ?? systemId),
      locationId: Number(locationInfo?.locationId),
      zoneId: Number(locationInfo?.zoneId),
    };
    const scopedRules = alertRuleService.filterAndSortRulesForScope(rules, scope);
    const evaluations = new Map();

    for (const rule of scopedRules) {
      const config = rule.condition_config;
      if (typeof config?.parameter !== "string" || !config.parameter) continue;
      const dimensionKey = alertRuleService.deriveRuleDimensionKey(rule);
      const value = sensorData[config.parameter];
      if (!evaluations.has(dimensionKey)) {
        evaluations.set(dimensionKey, { value, rule: null });
      }
      const evaluation = evaluations.get(dimensionKey);
      if (!evaluation.rule && Number.isFinite(value) && alertRuleService.evaluateThreshold(config, value)) {
        evaluation.rule = rule;
      }
    }

    const active = await alertService.findAllActiveAlerts(source, systemId, alertType);
    for (const alert of active || []) {
      const evaluation = evaluations.get(alert.dimension_key);
      if (evaluation && (evaluation.rule || !Number.isFinite(evaluation.value))) continue;

      await alertService.updateAlertStatus(
        systemId, source, alertType, alertService.ALERT_STATUS.RESOLVED, null,
        { dimensionKey: alert.dimension_key, reason: "recovered" },
      ).catch((error) => {
        if (error?.code !== C.ALERT_NOT_FOUND) throw error;
      });
    }

    for (const [dimensionKey, { rule, value }] of evaluations) {
      if (!rule) continue;
      const message = await alertRuleService.renderRuleMessage(rule, {
        source_id: systemId, current_value: value, value,
      });
      await alertService.createAlert({
        source, source_id: systemId, alert_type: alertType, dimension_key: dimensionKey,
        rule_id: rule.id, severity: rule.severity, message,
      });
    }
  } catch (error) {
    logger.error("環境閾值警報評估失敗", {
      systemId, error: error?.message || String(error),
    });
  }
}

module.exports = {
  checkEnvironmentLocations,
  checkAndResolveThresholds,
};
