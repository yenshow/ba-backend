/**
 * 701 TCP-Link 背景輪詢：依設備管理中的 701 主機各跑單飛行輪詢。
 */

const licenseService = require("../../license/licenseService");
const soyalConfigService = require("./soyalConfigService");
const deviceConnectivityService = require("../../devices/deviceConnectivityService");
const {
  queryServerInfo,
  queryControllerStatus,
  queryControllerIo,
  parseControllerStatusRows,
  parseControllerIoRows,
  sleep,
  linkLogger,
} = require("./tcpLinkClient");

const QUALITY = {
  UNKNOWN: "unknown",
  OK: "ok",
  ERROR: "error",
};

const createEmptySnapshot = (deviceId = null) => ({
  deviceId,
  host: {
    quality: QUALITY.UNKNOWN,
    reachable: false,
    stale: true,
    version: null,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
  },
  nodes: [],
  ioByNodeKey: {},
  updatedAt: null,
  config: null,
});

/** @type {Map<number, ReturnType<typeof createEmptySnapshot>>} */
const snapshotsByDeviceId = new Map();
/** 相容舊 API：單一合併視圖（第一台成功／最後更新） */
let legacySnapshot = createEmptySnapshot();

let running = false;
let stopRequested = false;
let loopPromise = null;
/** 每 device 一筆 in-flight */
const flightByDeviceId = new Map();

const nodeKey = (area, node) => `${Number(area)}:${Number(node)}`;

const getDeviceFlight = (deviceId) => {
  const id = Number(deviceId) || 0;
  if (!flightByDeviceId.has(id)) {
    flightByDeviceId.set(id, Promise.resolve());
  }
  return flightByDeviceId.get(id);
};

const setDeviceFlight = (deviceId, promise) => {
  flightByDeviceId.set(Number(deviceId) || 0, promise);
};

const getSnapshot = (deviceId) => {
  if (deviceId != null && Number.isFinite(Number(deviceId))) {
    const snap =
      snapshotsByDeviceId.get(Number(deviceId)) ||
      createEmptySnapshot(Number(deviceId));
    return structuredClone(snap);
  }
  return structuredClone(legacySnapshot);
};

const getAllSnapshots = () => {
  const out = {};
  for (const [id, snap] of snapshotsByDeviceId.entries()) {
    out[id] = structuredClone(snap);
  }
  return out;
};

const refreshLegacySnapshot = () => {
  const enabledIds = [...snapshotsByDeviceId.keys()].sort((a, b) => a - b);
  if (enabledIds.length === 0) {
    legacySnapshot = createEmptySnapshot();
    return;
  }
  const first = snapshotsByDeviceId.get(enabledIds[0]);
  legacySnapshot = structuredClone(first || createEmptySnapshot());
};

const markError = (deviceId, message) => {
  const now = new Date().toISOString();
  const prev =
    snapshotsByDeviceId.get(deviceId) || createEmptySnapshot(deviceId);
  const prevNodes = Array.isArray(prev.nodes)
    ? prev.nodes.map((n) => ({ ...n, stale: true }))
    : [];
  const next = {
    ...prev,
    deviceId,
    host: {
      ...prev.host,
      quality: QUALITY.ERROR,
      reachable: false,
      stale: true,
      lastErrorAt: now,
      lastError: String(message || "unknown"),
    },
    nodes: prevNodes,
    updatedAt: now,
  };
  snapshotsByDeviceId.set(deviceId, next);
  refreshLegacySnapshot();
  try {
    deviceConnectivityService.markDeviceOffline(deviceId, { broadcast: true });
  } catch {
    // ignore
  }
};

const applySuccess = ({ deviceId, config, version, nodes, ioRows }) => {
  const now = new Date().toISOString();
  const prev =
    snapshotsByDeviceId.get(deviceId) || createEmptySnapshot(deviceId);
  const ioByNodeKey = { ...(prev.ioByNodeKey || {}) };
  for (const row of ioRows || []) {
    ioByNodeKey[nodeKey(row.area, row.node)] = {
      ...row,
      stale: false,
      updatedAt: now,
    };
  }

  const mergedNodes = (nodes || []).map((n) => {
    const key = nodeKey(n.area, n.node);
    const io = ioByNodeKey[key];
    return {
      ...n,
      stale: false,
      updatedAt: now,
      io: io
        ? {
            main: io.main,
            wg: io.wg,
            stale: Boolean(io.stale),
            updatedAt: io.updatedAt,
          }
        : n.online
          ? { main: null, wg: null, stale: true, updatedAt: null }
          : { main: null, wg: null, stale: false, updatedAt: now },
    };
  });

  const next = {
    deviceId,
    host: {
      quality: QUALITY.OK,
      reachable: true,
      stale: false,
      version: version ?? prev.host.version,
      lastSuccessAt: now,
      lastErrorAt: prev.host.lastErrorAt,
      lastError: null,
    },
    nodes: mergedNodes,
    ioByNodeKey,
    updatedAt: now,
    config: {
      host: config.host,
      port: config.port,
      area: config.area,
      nodeStart: config.nodeStart,
      nodeEnd: config.nodeEnd,
      enabled: config.enabled,
      deviceId,
    },
  };
  snapshotsByDeviceId.set(deviceId, next);
  refreshLegacySnapshot();
  try {
    deviceConnectivityService.markDeviceOnline(deviceId, { broadcast: true });
  } catch {
    // ignore
  }
};

const runOnce = async (config, { includeServerInfo = false } = {}) => {
  const deviceId = Number(config.deviceId) || 0;
  const link = soyalConfigService.toLinkOptions(config);
  const range = {
    area: config.area,
    startNode: config.nodeStart,
    endNode: config.nodeEnd,
  };

  const prev =
    snapshotsByDeviceId.get(deviceId) || createEmptySnapshot(deviceId);
  let version = prev.host.version;
  if (includeServerInfo || !version) {
    try {
      const info = await queryServerInfo(link);
      const infoRow = info.matched?.[0] || {};
      version =
        infoRow.ver ||
        infoRow.version ||
        infoRow.Version ||
        version ||
        null;
    } catch (err) {
      linkLogger.debug("1000 診斷略過", { error: err?.message || String(err) });
    }
  }

  const statusResult = await queryControllerStatus(link, range);
  const nodes = parseControllerStatusRows(
    statusResult.matched,
    range.startNode,
    range.endNode,
  );

  let ioRows = [];
  if (nodes.some((n) => n.online === true)) {
    const ioResult = await queryControllerIo(link, range);
    ioRows = parseControllerIoRows(ioResult.matched);
  }

  applySuccess({ deviceId, config, version, nodes, ioRows });
  return getSnapshot(deviceId);
};

const enqueueForDevice = (deviceId, fn) => {
  const prev = getDeviceFlight(deviceId);
  const run = prev.then(fn, fn);
  setDeviceFlight(
    deviceId,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
};

const testConnection = async (partialConfig) => {
  const config = soyalConfigService.sanitizeInput({
    ...partialConfig,
    enabled: true,
  });
  if (partialConfig?.deviceId != null) {
    config.deviceId = Number(partialConfig.deviceId);
  } else {
    config.deviceId = 0;
  }
  if (!config.host || !config.loginUser) {
    const err = new Error("測試連線需要主機與登入帳號");
    err.statusCode = 400;
    throw err;
  }
  return enqueueForDevice(config.deviceId, async () => {
    const snap = await runOnce(config, { includeServerInfo: true });
    return {
      ok: snap.host.quality === QUALITY.OK,
      snapshot: snap,
    };
  });
};

const pollLoop = async () => {
  while (!stopRequested) {
    let configs = [];
    try {
      await soyalConfigService.migrateLegacySettingsToDeviceIfNeeded();
      configs = await soyalConfigService.listEnabledSoyalLinkConfigs();
    } catch (err) {
      linkLogger.warn("讀取 701 設備設定失敗", {
        error: err?.message || String(err),
      });
      await sleep(5000);
      continue;
    }

    const activeIds = new Set(configs.map((c) => c.deviceId));
    for (const id of [...snapshotsByDeviceId.keys()]) {
      if (!activeIds.has(id)) snapshotsByDeviceId.delete(id);
    }
    refreshLegacySnapshot();

    if (configs.length === 0) {
      await sleep(5000);
      continue;
    }

    let minInterval = 5000;
    await Promise.all(
      configs.map(async (config) => {
        minInterval = Math.min(minInterval, config.pollIntervalMs || 5000);
        try {
          await enqueueForDevice(config.deviceId, () => runOnce(config));
        } catch (err) {
          linkLogger.warn("701 輪詢失敗", {
            error: err?.message || String(err),
            deviceId: config.deviceId,
            host: config.host,
            port: config.port,
          });
          markError(config.deviceId, err?.message || String(err));
        }
      }),
    );

    await sleep(minInterval);
  }
};

const start = async () => {
  if (running) return { started: false, reason: "already_running" };
  stopRequested = false;
  running = true;
  loopPromise = pollLoop().finally(() => {
    running = false;
    loopPromise = null;
  });
  linkLogger.info("701 TCP-Link 輪詢已啟動（依設備）");
  return { started: true };
};

const stop = async () => {
  const wasRunning = running || Boolean(loopPromise);
  stopRequested = true;
  if (loopPromise) {
    try {
      await Promise.race([loopPromise, sleep(1500)]);
    } catch {
      // ignore
    }
  }
  running = false;
  if (wasRunning) {
    linkLogger.info("701 TCP-Link 輪詢已停止");
  }
  return { stopped: true };
};

const reconcile = async ({ licensedFeatures } = {}) => {
  const features =
    licensedFeatures ?? (await licenseService.getEffectiveLicensedFeatures());
  const allowed = licenseService.hasLicensedFeature(features, "people_counting");

  await soyalConfigService.migrateLegacySettingsToDeviceIfNeeded();
  const enabled = await soyalConfigService.listEnabledSoyalLinkConfigs();

  if (!allowed || enabled.length === 0) {
    await stop();
    if (!allowed) {
      legacySnapshot = {
        ...legacySnapshot,
        host: {
          ...legacySnapshot.host,
          quality: QUALITY.UNKNOWN,
          lastError: "people_counting 未授權或未啟用",
        },
      };
    }
    return {
      armed: false,
      enabled: enabled.length > 0,
      licensed: allowed,
      deviceCount: enabled.length,
    };
  }

  await start();
  return {
    armed: true,
    enabled: true,
    licensed: true,
    deviceCount: enabled.length,
  };
};

module.exports = {
  QUALITY,
  getSnapshot,
  getAllSnapshots,
  testConnection,
  runOnce,
  start,
  stop,
  reconcile,
  nodeKey,
};
