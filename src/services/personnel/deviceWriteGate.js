/**
 * 門禁設備寫入跨程序互斥（pg session advisory lock）
 * 單人／地點／全站 sync 共用，避免同 deviceId 並行寫入。
 */
const { AsyncLocalStorage } = require("node:async_hooks");
const { Pool } = require("pg");
const { database } = require("../../config");
const { DEVICE_CONCURRENCY } = require("../../config/deviceSyncTiming");
const logger = require("../../utils/logger").createLogger("DeviceWriteGate");

/** 與 deviceId 組成雙 int key（避免與 roll-call 等 namespace 碰撞） */
const DEVICE_WRITE_LOCK_NS = 92017301;
const heldDevice = new AsyncLocalStorage();
const pendingByDevice = new Map();

// 設備 I/O 和退避期間保留 session lock，使用獨立池以免阻塞事件入庫。
const lockPool = new Pool({
  host: database.host,
  port: database.port,
  user: database.user,
  password: database.password,
  database: database.database,
  max: DEVICE_CONCURRENCY,
  allowExitOnIdle: true,
});
lockPool.on("error", (error) => {
  logger.warn("設備寫入鎖連線中斷", { error: error.message });
});

/**
 * @param {number} deviceId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
async function withDeviceWriteLock(deviceId, fn) {
  const id = Math.trunc(Number(deviceId));
  if (!Number.isFinite(id) || id <= 0) {
    return fn();
  }
  if (heldDevice.getStore() === id) return fn();

  const previous = pendingByDevice.get(id);
  const current = (previous || Promise.resolve()).then(() => runWithLock(id, fn));
  const tail = current.catch(() => {});
  pendingByDevice.set(id, tail);
  try {
    return await current;
  } finally {
    if (pendingByDevice.get(id) === tail) pendingByDevice.delete(id);
  }
}

async function runWithLock(id, fn) {
  const client = await lockPool.connect();
  let locked = false;
  let discard = false;
  const onError = () => { discard = true; };
  client.on("error", onError);
  try {
    await client.query("SELECT pg_advisory_lock($1, $2)", [DEVICE_WRITE_LOCK_NS, id]);
    locked = true;
    return await heldDevice.run(id, fn);
  } finally {
    if (locked && !discard) {
      try {
        await client.query("SELECT pg_advisory_unlock($1, $2)", [DEVICE_WRITE_LOCK_NS, id]);
      } catch (error) {
        discard = true;
        logger.warn("釋放設備寫入鎖失敗", { deviceId: id, error: error.message });
      }
    }
    client.removeListener("error", onError);
    client.release(discard || !locked);
  }
}

module.exports = {
  withDeviceWriteLock,
};
