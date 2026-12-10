/** 跨系統共用 Modbus 連線與讀寫容量，為 DI/DO 保留席位。 */

const { AsyncLocalStorage } = require("node:async_hooks");
const { performance } = require("node:perf_hooks");
const C = require("../../utils/apiErrorCodes");
const { createApiError } = require("../../utils/apiErrors");
const {
  MODBUS_GLOBAL_CONCURRENCY,
  MODBUS_RESERVED_PRIORITY_SLOTS,
  MODBUS_STANDARD_QUEUE_LIMIT,
  MODBUS_PRIORITY_QUEUE_LIMIT,
  MODBUS_QUEUE_WAIT_LIMIT_MS,
} = require("../../config/realtimeTiming");

const GLOBAL_CONCURRENCY = MODBUS_GLOBAL_CONCURRENCY;
const RESERVED_PRIORITY_SLOTS = MODBUS_RESERVED_PRIORITY_SLOTS;
const STANDARD_CONCURRENCY = GLOBAL_CONCURRENCY - RESERVED_PRIORITY_SLOTS;
const WAIT_SAMPLE_LIMIT = 128;
const priorityContext = new AsyncLocalStorage();

const createLane = (queueLimit) => ({
  active: 0,
  queued: 0,
  queueLimit,
  rejected: 0,
  expired: 0,
  started: 0,
  waitSamples: [],
});
const standard = createLane(MODBUS_STANDARD_QUEUE_LIMIT);
const priority = createLane(MODBUS_PRIORITY_QUEUE_LIMIT);
const queue = [];
const activeEndpoints = new Set();
let peakQueueSize = 0;

const isModbusBusy = (error) => error?.code === C.MODBUS_BUSY;
const busyError = () => createApiError(C.MODBUS_BUSY, "Modbus 處理中，請稍後再試");

function findNext() {
  const blockedEndpoints = new Set(activeEndpoints);
  let standardIndex = -1;
  for (const [index, item] of queue.entries()) {
    if (item.endpoint != null) {
      if (blockedEndpoints.has(item.endpoint)) continue;
      blockedEndpoints.add(item.endpoint);
    }
    if (item.lane === priority) return index;
    if (standardIndex < 0 && standard.active < STANDARD_CONCURRENCY) standardIndex = index;
  }
  return standardIndex;
}

function removeQueued(index) {
  const [item] = queue.splice(index, 1);
  item.lane.queued--;
  clearTimeout(item.timer);
  return item;
}

function next() {
  while (standard.active + priority.active < GLOBAL_CONCURRENCY && queue.length > 0) {
    const index = findNext();
    if (index < 0) return;
    const { lane, endpoint, fn, resolve, reject, queuedAt } = removeQueued(index);
    if (performance.now() - queuedAt >= MODBUS_QUEUE_WAIT_LIMIT_MS) {
      lane.expired++;
      reject(busyError());
      continue;
    }
    if (endpoint != null) activeEndpoints.add(endpoint);
    lane.active++;
    lane.waitSamples[lane.started % WAIT_SAMPLE_LIMIT] = performance.now() - queuedAt;
    lane.started++;
    Promise.resolve()
      .then(() => priorityContext.run(lane === priority, fn))
      .finally(() => {
        lane.active--;
        if (endpoint != null) activeEndpoints.delete(endpoint);
        next();
      })
      .then(resolve, reject);
  }
}

const run = (fn, endpoint = null) =>
  new Promise((resolve, reject) => {
    const lane = priorityContext.getStore() === true ? priority : standard;
    if (lane.queued >= lane.queueLimit) {
      lane.rejected++;
      reject(busyError());
      return;
    }
    const item = { lane, endpoint, fn, resolve, reject, queuedAt: performance.now(), timer: null };
    item.timer = setTimeout(() => {
      const index = queue.indexOf(item);
      if (index < 0) return;
      removeQueued(index);
      lane.expired++;
      reject(busyError());
      next();
    }, MODBUS_QUEUE_WAIT_LIMIT_MS);
    queue.push(item);
    lane.queued++;
    next();
    peakQueueSize = Math.max(peakQueueSize, queue.length);
  });

const runWithPriority = (fn) => priorityContext.run(true, fn);

function describeLane(lane, now) {
  const sorted = [...lane.waitSamples].sort((a, b) => a - b);
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  const oldest = queue.find((item) => item.lane === lane);
  return {
    activeCount: lane.active,
    queueSize: lane.queued,
    queueLimit: lane.queueLimit,
    rejectedCount: lane.rejected,
    expiredCount: lane.expired,
    oldestWaitMs: oldest ? Math.round(now - oldest.queuedAt) : null,
    startedCount: lane.started,
    waitSampleCount: sorted.length,
    waitP95Ms: p95 === undefined ? null : Math.round(p95),
  };
}

function getStats() {
  const now = performance.now();
  return {
    concurrency: GLOBAL_CONCURRENCY,
    reservedPrioritySlots: RESERVED_PRIORITY_SLOTS,
    activeCount: standard.active + priority.active,
    queueSize: queue.length,
    queueWaitLimitMs: MODBUS_QUEUE_WAIT_LIMIT_MS,
    peakQueueSize,
    standard: describeLane(standard, now),
    priority: describeLane(priority, now),
  };
}

module.exports = { run, runWithPriority, getStats, isModbusBusy, STANDARD_CONCURRENCY };
