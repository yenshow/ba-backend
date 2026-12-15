/**
 * 門禁事件補齊：訂閱／heartbeat 觸發後，依 serialNo 水位短查 AcsEvent。
 * 以序號區間查詢；寫入時依設備、序號及事件時間辨識重播。
 * 對齊 SDK NET_DVR_ACS_EVENT_COND.dwBeginSerialNo／dwEndSerialNo。
 */
const logger = require("../../utils/logger").createLogger(
  "ISAPI Access Catchup",
);
const db = require("../../database/db");
const accessControlService = require("./accessControlService");
const {
  shouldQueueAccessEventPicture,
} = require("../peopleCounting/accessControlLogLabels");
const {
  ACS_EVENT_INCOMPLETE,
  fetchAcsEvents,
  toAcsEventPayload,
  getMaxStoredSerialNo,
  parseSerialNo,
} = require("./isapiAcsEventQuery");
const {
  downloadIsapiPicture,
  formatIsapiLocalDateTime,
  DEFAULT_DEBOUNCE_MS,
} = require("../isapi/isapiEventBackfillCommon");
const {
  persistIsapiEvent,
  isProcessableEvent,
  attachPictureToEvent,
} = require("./isapiAccessEventPersistence");

const PAGE_SIZE = 30;
const MAX_CATCHUP_SPAN = 300;
/** 單次最多查五批（合計約 1500 序號） */
const MAX_CATCHUP_ROUNDS = 5;
/** 跨設備補收同時執行上限（即時寫入不走此閘） */
const CATCHUP_MAX_CONCURRENT = 4;
/** 實機多半拒 beginSerialNo=0；送查下限為 1 */
const MIN_BEGIN_SERIAL_NO = 1;
/** 同類 WARN 節流（每設備） */
const WARN_THROTTLE_MS = 10 * 60 * 1000;
/** @type {Map<number, {hintSerialNo: number|null, heartbeat: boolean, timer: ReturnType<typeof setTimeout>|null}>} */
const pendingCatchups = new Map();
/** @type {Map<string, number>} */
const lastWarnAtByKey = new Map();

let catchupInflight = 0;
/** @type {Array<() => void>} */
const catchupWaitQueue = [];

function warnThrottled(key, message, meta) {
  const now = Date.now();
  const prev = lastWarnAtByKey.get(key) || 0;
  if (now - prev < WARN_THROTTLE_MS) return;
  lastWarnAtByKey.set(key, now);
  logger.warn(message, meta);
}

async function primeAccessEventCatchup(deviceId) {
  const id = Number(deviceId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const selectCursor = () => db.query(
    "SELECT serial_no FROM isapi_access_catchup_cursors WHERE device_id = ?",
    [id],
  );
  let [cursor] = await selectCursor();
  if (!cursor) {
    const latestStored = await getMaxStoredSerialNo(id);
    const seed = latestStored == null ? null : Math.max(-1, latestStored - MAX_CATCHUP_SPAN);
    const inserted = await db.query(
      `INSERT INTO isapi_access_catchup_cursors (device_id, serial_no) VALUES (?, ?)
       ON CONFLICT (device_id) DO NOTHING RETURNING serial_no`,
      [id, seed],
    );
    [cursor] = inserted.length > 0 ? inserted : await selectCursor();
  }
  return cursor?.serial_no == null ? null : Number(cursor.serial_no);
}

/**
 * 協議佔位時間：僅在實機拒絕「純序號」Cond 時補送，不用來篩選／去重。
 */
function protocolPlaceholderTimes() {
  const end = new Date();
  const start = new Date(end.getTime() - 365 * 24 * 60 * 60 * 1000);
  return {
    startTime: formatIsapiLocalDateTime(start),
    endTime: formatIsapiLocalDateTime(end),
  };
}

async function fetchBySerial(client, { deviceId, beginSerialNo, endSerialNo }) {
  const base = {
    beginSerialNo,
    endSerialNo,
    pageSize: PAGE_SIZE,
    maxPages: endSerialNo - beginSerialNo + 2,
    requireComplete: true,
  };
  try {
    return await fetchAcsEvents(client, base);
  } catch (error) {
    if (error.code === ACS_EVENT_INCOMPLETE) throw error;
    const placeholder = protocolPlaceholderTimes();
    warnThrottled(`serial-query:${deviceId}`, "AcsEvent 序號查詢失敗，改送協議佔位時間重試", {
      deviceId,
      beginSerialNo,
      endSerialNo,
      error: error?.message || String(error),
    });
    return fetchAcsEvents(client, {
      ...base,
      startTime: placeholder.startTime,
      endTime: placeholder.endTime,
    });
  }
}

async function maybeAttachPicture(client, eventId, payload) {
  if (
    eventId == null ||
    !shouldQueueAccessEventPicture(payload) ||
    !payload.pictureURL
  ) {
    return;
  }
  const pic = await downloadIsapiPicture(client, payload.pictureURL);
  if (pic) await attachPictureToEvent(eventId, pic);
}

async function withCatchupSlot(fn) {
  if (catchupInflight >= CATCHUP_MAX_CONCURRENT) {
    await new Promise((resolve) => {
      catchupWaitQueue.push(resolve);
    });
  } else {
    catchupInflight += 1;
  }
  try {
    return await fn();
  } finally {
    const next = catchupWaitQueue.shift();
    if (next) next();
    else catchupInflight -= 1;
  }
}

/**
 * @returns {Promise<{ matched: number, inserted: number, maxSerialInBatch: number|null }>}
 */
async function ingestCatchupSpan(
  client,
  { deviceId, deviceIp, beginSerialNo, endSerialNo },
) {
  const items = await fetchBySerial(client, {
    deviceId,
    beginSerialNo,
    endSerialNo,
  });
  let inserted = 0;
  let maxSerialInBatch = null;
  for (const item of items) {
    const payload = toAcsEventPayload(item);
    const serial = payload.serialNo;
    if (serial == null || serial < beginSerialNo || serial > endSerialNo) continue;
    maxSerialInBatch =
      maxSerialInBatch == null ? serial : Math.max(maxSerialInBatch, serial);

    if (!isProcessableEvent(payload)) continue;
    const result = await persistIsapiEvent({
      deviceId,
      deviceIp: deviceIp || "",
      eventTime: String(item.time ?? item.dateTime ?? ""),
      payload: { ...payload, catchup: true },
    });
    if (result.inserted) inserted += 1;
    if (result.id != null && !result.hasPicture) {
      await maybeAttachPicture(client, result.id, payload);
    }
  }
  return { matched: items.length, inserted, maxSerialInBatch };
}

async function runCatchup({ deviceId, deviceIp, hintSerialNo, heartbeat }) {
  const last = await primeAccessEventCatchup(deviceId);
  if (hintSerialNo === last) {
    if (!heartbeat) return;
    hintSerialNo = null;
  }
  const { client } = await accessControlService.getDeviceAndClient(deviceId);

  // 新設備或設備送出較低的新序號時，先回掃該 hint 前一批。
  // 實機拒 beginSerialNo=0（badJsonContent），送查一律 clamp >= 1。
  let beginSerialNo = hintSerialNo != null && (last == null || hintSerialNo < last)
    ? Math.max(MIN_BEGIN_SERIAL_NO, hintSerialNo - MAX_CATCHUP_SPAN + 1)
    : Math.max(MIN_BEGIN_SERIAL_NO, (last ?? -1) + 1);
  let totalMatched = 0;
  let totalInserted = 0;
  let rounds = 0;

  for (let round = 0; round < MAX_CATCHUP_ROUNDS; round += 1) {
    if (hintSerialNo != null && beginSerialNo > hintSerialNo) break;
    const endSerialNo = Math.min(
      beginSerialNo + MAX_CATCHUP_SPAN - 1,
      hintSerialNo ?? Infinity,
    );
    rounds += 1;
    const span = await ingestCatchupSpan(client, {
      deviceId,
      deviceIp,
      beginSerialNo,
      endSerialNo,
    });
    totalMatched += span.matched;
    totalInserted += span.inserted;

    // 有 hint 時已知設備走到該序號，空窗也可往後找；heartbeat 不跨過未出現的尾端。
    const scannedThrough = hintSerialNo != null ? endSerialNo : span.maxSerialInBatch;
    if (scannedThrough != null) {
      await db.query(
        "UPDATE isapi_access_catchup_cursors SET serial_no = ? WHERE device_id = ?",
        [scannedThrough, deviceId],
      );
    }
    if (scannedThrough !== endSerialNo) break;
    beginSerialNo = endSerialNo + 1;
  }

  if (hintSerialNo != null && beginSerialNo <= hintSerialNo) {
    scheduleAccessEventCatchup({ deviceId, deviceIp, hintSerialNo });
  }
  if (totalInserted > 0) {
    logger.info("門禁事件 serialNo 補齊完成", {
      deviceId,
      matched: totalMatched,
      inserted: totalInserted,
      rounds,
    });
  }
}

/**
 * 訂閱驗證事件或 heartbeat 觸發；同設備合併觸發且不重疊執行。
 * 多次驗證事件合併時保留較大的 hintSerialNo。
 * @param {{ deviceId: number, deviceIp?: string, hintSerialNo?: number|null }} options
 */
function scheduleAccessEventCatchup({ deviceId, deviceIp, hintSerialNo, heartbeat = false }) {
  deviceId = Number(deviceId);
  if (!Number.isFinite(deviceId) || deviceId <= 0) return;
  const hint = parseSerialNo(hintSerialNo);
  heartbeat ||= hint == null;
  const job = pendingCatchups.get(deviceId);
  if (job) {
    job.heartbeat ||= heartbeat;
    if (hint != null) job.hintSerialNo = Math.max(job.hintSerialNo ?? hint, hint);
    // 即時事件防抖。訂閱／heartbeat 已排定時，後續事件不能延後它。
    if (job.timer && !job.heartbeat) {
      job.timer.refresh();
    }
    return;
  }

  const pending = { hintSerialNo: hint, heartbeat, timer: null };
  pendingCatchups.set(deviceId, pending);
  const jitterMs = heartbeat ? (deviceId % 8) * 50 : 0;
  pending.timer = setTimeout(async () => {
    pending.timer = null;
    try {
      await withCatchupSlot(() => {
        const { hintSerialNo, heartbeat } = pending;
        pending.hintSerialNo = null;
        pending.heartbeat = false;
        return runCatchup({ deviceId, deviceIp, hintSerialNo, heartbeat });
      });
    } catch (error) {
      warnThrottled(`catchup-fail:${deviceId}`, "門禁事件補齊失敗", {
        deviceId,
        error: error?.message || String(error),
      });
    } finally {
      pendingCatchups.delete(deviceId);
      if (pending.heartbeat || pending.hintSerialNo != null) {
        scheduleAccessEventCatchup({
          deviceId,
          deviceIp,
          hintSerialNo: pending.hintSerialNo,
          heartbeat: pending.heartbeat,
        });
      }
    }
  }, DEFAULT_DEBOUNCE_MS + jitterMs);
}

module.exports = {
  scheduleAccessEventCatchup,
  primeAccessEventCatchup,
};
