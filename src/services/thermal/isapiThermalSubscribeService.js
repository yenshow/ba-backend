/**
 * 火災檢測攝影機測溫佈防（eventMode=list：TMPA 預警＋TMA）。
 * 對象：category_code=fire_detection、未封存、已填 host／帳號的設備。
 * 一機只能一條 subscribeEvent，勿與 probe 同時佔線。
 */
const deviceService = require("../devices/deviceService");
const { createIsapiClient } = require("../accessControl/isapiClient");
const { materializeDeviceConfig } = require("../../utils/deviceConfigCrypto");
const logger = require("../../utils/logger").createLogger("ISAPI Thermal Subscribe");
const db = require("../../database/db");
const isapiTimeSyncService = require("../isapi/isapiTimeSyncService");
const {
  createSubscribeManager,
  consumeMultipartEventStream,
} = require("../isapi/isapiSubscribeLoop");
const { filterEnabledDeviceIds } = require("../devices/deviceEnabledFilter");
const {
  parseTmaEvent,
  createThermalPartQueue,
  isThermalImagePart,
} = require("./isapiThermalEventParser");
const { persistThermalAlarm } = require("./isapiThermalPersistence");

const SUBSCRIBE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<SubscribeEvent version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
    <heartbeat>30</heartbeat>
    <eventMode>list</eventMode>
    <EventList>
        <Event>
            <type>TMPA</type>
        </Event>
        <Event>
            <type>TMA</type>
        </Event>
    </EventList>
</SubscribeEvent>`;

async function getDeviceIdsToSubscribe() {
  const rows = await db.query(
    `
      SELECT d.id
      FROM active_devices d
      INNER JOIN device_models dm ON dm.id = d.model_id AND dm.archived_at IS NULL
      WHERE d.type_code = 'camera'
        AND dm.category_code = 'fire_detection'
        AND NULLIF(BTRIM(d.config->>'host'), '') IS NOT NULL
        AND NULLIF(BTRIM(d.config->>'username'), '') IS NOT NULL
      ORDER BY d.id ASC
    `,
    [],
  );
  const ids = (rows || []).map((row) => Number(row.id)).filter((id) => id > 0);
  return filterEnabledDeviceIds(ids);
}

async function getDeviceClient(deviceId) {
  const { device } = await deviceService.getDeviceById(deviceId);
  // DB 密碼為 enc:v1:…；Digest 必須用明文（與門禁 subscribe／TimeSync 相同）
  const cfg = materializeDeviceConfig(device?.config || {}) || {};
  if (!cfg.host || !cfg.username || !cfg.password) {
    throw new Error("火災檢測攝影機連線設定不完整");
  }
  return {
    device: { ...device, config: cfg },
    client: createIsapiClient(cfg, { typeCode: device.type_code }),
  };
}

async function flushReady(deviceId, ready) {
  if (!ready?.parsed) return;
  const images = Array.isArray(ready.images) ? ready.images : [];
  const saved = await persistThermalAlarm({
    deviceId,
    parsed: ready.parsed,
    images,
  });
  if (saved?.inserted) {
    logger.info("[ISAPI Thermal] 已寫入 TMA", {
      deviceId,
      eventId: saved.id,
      alertId: saved.alertId || null,
      pictures: images.length,
      eventState: ready.parsed.eventState,
    });
  }
}

async function consumeEventStream(stream, contentType, deviceId, abortSignal) {
  const queue = createThermalPartQueue();
  await consumeMultipartEventStream({
    stream,
    contentType,
    abortSignal,
    preferContentLength: false,
    onPart: async (headerStr, body) => {
      const contentTypePart =
        (headerStr.match(/Content-Type:\s*([^\r\n]+)/i) || [])[1] || "";
      if (isThermalImagePart(contentTypePart, body)) {
        const step = queue.pushImage(body);
        if (step.ready) await flushReady(deviceId, step.ready);
        return;
      }

      const rawBody = body.toString("utf8").replace(/^\uFEFF/, "").trim();
      const looksXml =
        /xml/i.test(contentTypePart) ||
        (rawBody.startsWith("<") && /eventType/i.test(rawBody));
      const looksJson = rawBody.startsWith("{") && /eventType/i.test(rawBody);
      if (!looksXml && !looksJson) return;

      const parsed = parseTmaEvent(rawBody);
      if (parsed?.kind === "heartbeat") return;

      const step = queue.pushXml(rawBody);
      if (step.flushed) await flushReady(deviceId, step.flushed);
      if (step.ready) await flushReady(deviceId, step.ready);
    },
    onPartError: (err) => {
      logger.warn("[ISAPI Thermal] part 處理失敗", {
        deviceId,
        message: err?.message || String(err),
      });
    },
  });
}

async function runSubscribeForDevice(deviceId, abortSignal) {
  if (abortSignal?.aborted) return;
  const { device, client } = await getDeviceClient(deviceId);
  await isapiTimeSyncService.syncOnConnect(device);
  const res = await client.requestSubscribeStream(SUBSCRIBE_XML);
  const contentType = res.headers["content-type"] || "";
  await consumeEventStream(res.data, contentType, deviceId, abortSignal);
}

const manager = createSubscribeManager({
  logger,
  keyOf: (deviceId) => deviceId,
  listTargets: getDeviceIdsToSubscribe,
  runOnce: runSubscribeForDevice,
  onStreamEnded: (deviceId) => {
    logger.warn("[ISAPI Thermal] 訂閱串流結束，將重連", { deviceId });
  },
  onReconnectError: (deviceId, error) => {
    logger.warn("[ISAPI Thermal] 訂閱連線中斷，將重連", {
      deviceId,
      error: error?.message || String(error),
      statusCode: error?.statusCode ?? null,
    });
  },
  onRefresh: ({ targets }) => {
    logger.info("[ISAPI Thermal] 訂閱刷新", { count: targets.length });
  },
  buildStatus: ({ started, targets }) => ({
    started,
    deviceIds: [...targets],
  }),
  buildRefreshResult: ({ started, targets }) => ({
    started,
    deviceIds: [...targets],
  }),
});

module.exports = {
  start: manager.start,
  stop: manager.stop,
  refresh: manager.refresh,
  getSubscribeStatus: manager.getSubscribeStatus,
  getDeviceIdsToSubscribe,
};
