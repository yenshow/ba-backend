/**
 * 能源 Monitor：輪詢 include_device_ids 表計 → 寫入 readings → WS → 內建 incident 偵測
 */
const db = require("../../database/db");
const modbusBatchService = require("../devices/modbusBatchService");
const { isModbusBusy } = require("../devices/modbusGlobalLimiter");
const deviceLoggingConfig = require("../devices/deviceLoggingConfig");
const energySettingsService = require("../energy/energySettingsService");
const energyReadingsService = require("../energy/energyReadingsService");
const energyAlertEvaluator = require("../energy/energyAlertEvaluator");
const { computeStationDemand } = require("../energy/energyDemandService");
const websocketService = require("../websocket/websocketService");
const logger = require("../../utils/logger").createLogger("energyMonitor");
const {
  ENERGY_RAW_WRITE_INTERVAL_MS,
} = require("../../config/realtimeTiming");
const { parseConfig } = require("../../utils/deviceHelpers");
const { isValidEnergyParameterKey } = require("../../constants/energyParameterCatalog");
const { sqlAndEnabled } = require("../devices/deviceEnabledFilter");

const lastRawWriteByDevice = new Map();
/** 上次已推播的讀數簽章（deviceId → JSON）；相同則略過 energy:reading:new */
const lastEmittedReadingSigByDevice = new Map();

const energyReadingSignature = (data, online) =>
  JSON.stringify({
    online: !!online,
    data: data && typeof data === "object" ? data : {},
  });

/**
 * 依參數逐點 batchRead（modbusBatchService 會合併連續區間，且單次 ≤125）。
 * 勿對整段 min～max 一次讀：A21 等表計位址跨 0x0F00～0x3006，連讀必失敗。
 */
async function readMeterValues(enabledValues, deviceConfig, meta = {}) {
  const deviceValues = {};
  const registerTypes = [
    { type: "holding", batchType: "holding" },
    { type: "input", batchType: "input" },
    { type: "coils", batchType: "coil" },
    { type: "discrete", batchType: "discrete" },
  ];

  for (const { type: registerType, batchType } of registerTypes) {
    const group = enabledValues.filter(
      (v) =>
        (v.register_type || "holding") === registerType &&
        isValidEnergyParameterKey(v.name),
    );
    if (group.length === 0) continue;

    const requests = group.map((vc, idx) => ({
      host: deviceConfig.host,
      port: deviceConfig.port,
      unitId: deviceConfig.unitId,
      registerType: batchType,
      address: Number(vc.address),
      length: Math.max(1, Number(vc.length) || 1),
      meta: { idx, name: vc.name },
    }));

    let results;
    try {
      results = await modbusBatchService.batchRead(requests);
    } catch (err) {
      if (isModbusBusy(err)) throw err;
      logger.warn("讀取暫存器失敗", {
        deviceId: meta.deviceId,
        deviceName: meta.deviceName,
        host: deviceConfig.host,
        port: deviceConfig.port,
        unitId: deviceConfig.unitId,
        error: err.message,
        registerType,
        paramCount: group.length,
      });
      continue;
    }

    for (let i = 0; i < group.length; i++) {
      const valueConfig = group[i];
      const result = results?.[i];
      if (!result || result.ok !== true) {
        if (result?.error) {
          logger.warn("參數讀取失敗", {
            deviceId: meta.deviceId,
            name: valueConfig.name,
            address: valueConfig.address,
            error: result.error,
          });
        }
        continue;
      }
      const modbusData = result.data;
      const len = Math.max(1, Number(valueConfig.length) || 1);
      const rawValue =
        Array.isArray(modbusData) && modbusData.length >= len
          ? len === 1
            ? modbusData[0]
            : modbusData.slice(0, len)
          : null;
      if (rawValue === null || rawValue === undefined) continue;
      const converted = deviceLoggingConfig.applyConversion(
        rawValue,
        valueConfig.conversion,
        valueConfig.dataType || "uint16",
      );
      if (typeof converted === "number" && !Number.isNaN(converted)) {
        deviceValues[valueConfig.name] = converted;
      }
    }
  }
  return deviceValues;
}

function buildDeviceConfig(rawConfig) {
  const cfg = parseConfig(rawConfig) || {};
  return {
    host: cfg.ip || cfg.host,
    port: Number(cfg.port) || 502,
    unitId: Number(cfg.unit_id ?? cfg.unitId ?? 1) || 1,
  };
}

async function checkEnergyMeters() {
  const { config } = await energySettingsService.getSettings();
  const includeIds = config.include_device_ids || [];

  if (includeIds.length === 0) {
    await energyAlertEvaluator.syncContractDemandAlerts({
      demandKw: null,
      contractKw: config.contract_capacity_kw,
      hasSample: false,
    });
    await energyAlertEvaluator.syncMeterStaleAlerts({
      latestByDeviceId: new Map(),
      includeDeviceIds: [],
    });
    return;
  }

  const devices = await db.query(
    `SELECT d.id, d.name, d.config as device_config
     FROM active_devices d
     WHERE d.id = ANY($1::int[])
       AND d.type_code = 'sensor'
       ${sqlAndEnabled("d.enabled")}`,
    [includeIds],
  );

  const now = Date.now();
  const latestByDeviceId = new Map();
  const liveSamples = new Map();

  const latestRows = await energyReadingsService.getLatestReadings(includeIds);
  for (const row of latestRows || []) {
    latestByDeviceId.set(row.device_id, {
      recordedAt: row.recorded_at,
      deviceName: row.device_name,
    });
  }

  const deferredDeviceIds = new Set();
  for (const device of devices || []) {
    const logging = await deviceLoggingConfig.getDeviceLoggingConfig(device.id);
    const energyValues = (logging.values || []).filter(
      (v) => v.enabled !== false && isValidEnergyParameterKey(v.name),
    );
    if (energyValues.length === 0) continue;

    const deviceConfig = buildDeviceConfig(device.device_config);
    if (!deviceConfig.host) {
      logger.warn("設備缺少 IP", { deviceId: device.id });
      continue;
    }

    let data = {};
    let online = false;
    try {
      data = await readMeterValues(energyValues, deviceConfig, {
        deviceId: device.id,
        deviceName: device.name,
      });
      online = Object.keys(data).length > 0;
    } catch (err) {
      if (isModbusBusy(err)) {
        deferredDeviceIds.add(device.id);
        continue;
      }
      logger.warn("表計讀取失敗", { deviceId: device.id, error: err.message });
    }

    if (online) {
      latestByDeviceId.set(device.id, {
        recordedAt: new Date(),
        deviceName: device.name,
      });
      const lastWrite = lastRawWriteByDevice.get(device.id) || 0;
      if (now - lastWrite >= ENERGY_RAW_WRITE_INTERVAL_MS) {
        await energyReadingsService.saveReading({ deviceId: device.id, data });
        lastRawWriteByDevice.set(device.id, now);

        if (typeof data.active_energy === "number") {
          await energyAlertEvaluator.evaluateReadingJump({
            deviceId: device.id,
            deviceName: device.name,
            activeEnergy: data.active_energy,
          });
        }
      }
      liveSamples.set(device.id, {
        demand: typeof data.demand === "number" ? data.demand : undefined,
        active_power:
          typeof data.active_power === "number" ? data.active_power : undefined,
        recordedAt: new Date(now),
      });
    } else {
      await energyAlertEvaluator.evaluateReadingJump({
        deviceId: device.id,
        deviceName: device.name,
        activeEnergy: null,
        resolveWhenNoSample: true,
      });
    }

    const sig = energyReadingSignature(data, online);
    if (lastEmittedReadingSigByDevice.get(device.id) !== sig) {
      lastEmittedReadingSigByDevice.set(device.id, sig);
      websocketService.emitEnergyReadingNew({
        deviceId: device.id,
        deviceName: device.name,
        recordedAt: new Date().toISOString(),
        data,
        online,
      });
    }
  }

  const removedIds = includeIds.filter(
    (id) => !(devices || []).some((d) => d.id === id),
  );
  if (removedIds.length > 0) {
    await energyAlertEvaluator.disableAllDeviceEnergyAlerts(removedIds);
  }

  if (deferredDeviceIds.size === 0) {
    const stationDemand = await computeStationDemand(includeIds, {
      now: new Date(now),
      liveSamples,
    });
    await energyAlertEvaluator.syncContractDemandAlerts({
      demandKw: stationDemand.demandKw,
      contractKw: config.contract_capacity_kw,
      hasSample: stationDemand.hasSample,
    });
  }

  await energyAlertEvaluator.syncMeterStaleAlerts({
    latestByDeviceId,
    includeDeviceIds: includeIds.filter((id) => !deferredDeviceIds.has(id)),
  });
}

module.exports = {
  checkEnergyMeters,
};
