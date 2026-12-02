/**
 * 門禁 heartbeat 補收跨批續撈條件
 *
 *   node tests/accessControl/accessEventCatchupContinue.test.js
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { DEFAULT_DEBOUNCE_MS } = require("../../src/services/isapi/isapiEventBackfillCommon");

function mockCatchup(t, availableThrough) {
  const base = "../../src/services/accessControl/";
  const entry = require.resolve(base + "isapiAccessEventCatchupService");
  const devices = require(base + "accessControlService");
  const query = require(base + "isapiAcsEventQuery");
  const persistence = require(base + "isapiAccessEventPersistence");
  const saved = new Set([100]);
  const ranges = [];
  t.mock.method(devices, "getDeviceAndClient", async () => ({ client: {} }));
  t.mock.method(query, "getMaxStoredSerialNo", async () => Math.max(...saved));
  t.mock.method(query, "fetchAcsEvents", async (_, { beginSerialNo, endSerialNo }) => {
    ranges.push([beginSerialNo, endSerialNo]);
    return Array.from({ length: Math.max(0, Math.min(endSerialNo, availableThrough) - beginSerialNo + 1) }, (_, index) => ({
      major: 5, minor: 75, serialNo: beginSerialNo + index,
    }));
  });
  t.mock.method(persistence, "persistIsapiEvent", async ({ payload }) => {
    const serial = payload.serialNo;
    const inserted = !saved.has(serial);
    saved.add(serial);
    return { id: serial, inserted, hasPicture: true };
  });
  delete require.cache[entry];
  const service = require(entry);
  t.after(() => { delete require.cache[entry]; });
  return { ...service, saved, ranges };
}

test("continues from the pre-reconnect cursor when a newer live hint gets coalesced with the heartbeat", async (t) => {
  const { primeAccessEventCatchup, scheduleAccessEventCatchup, saved, ranges } = mockCatchup(t, 501);
  await primeAccessEventCatchup(1);
  scheduleAccessEventCatchup({ deviceId: 1 });
  saved.add(501);
  scheduleAccessEventCatchup({ deviceId: 1, hintSerialNo: 501 });
  const deadline = Date.now() + 6000;
  while (saved.size < 402 && Date.now() < deadline) await delay(25);
  assert.deepEqual(ranges, [[101, 400], [401, 501]]);
  assert.equal(saved.size, 402);
});

test("debounces live requests and allows a heartbeat to stop postponement", async (t) => {
  const { primeAccessEventCatchup, scheduleAccessEventCatchup, ranges } = mockCatchup(t, 103);
  await primeAccessEventCatchup(1);
  scheduleAccessEventCatchup({ deviceId: 1, hintSerialNo: 101 });
  await delay(DEFAULT_DEBOUNCE_MS * 0.6);
  scheduleAccessEventCatchup({ deviceId: 1, hintSerialNo: 102 });
  await delay(DEFAULT_DEBOUNCE_MS * 0.6);
  assert.deepEqual(ranges, []);
  scheduleAccessEventCatchup({ deviceId: 1 });
  scheduleAccessEventCatchup({ deviceId: 1, hintSerialNo: 103 });
  await delay(DEFAULT_DEBOUNCE_MS * 0.65);
  assert.deepEqual(ranges, [[101, 103]]);
});

test("heartbeat stops after an incomplete serial range", async (t) => {
  const { primeAccessEventCatchup, scheduleAccessEventCatchup, ranges, saved } = mockCatchup(t, 410);
  await primeAccessEventCatchup(1);
  scheduleAccessEventCatchup({ deviceId: 1 });
  const deadline = Date.now() + 6000;
  while (saved.size < 311 && Date.now() < deadline) await delay(25);
  assert.deepEqual(ranges, [[101, 400], [401, 700]]);
  assert.equal(saved.size, 311);
});
