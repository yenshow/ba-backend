/**
 * 門禁 heartbeat 補收跨批續撈條件
 *
 *   node tests/accessControl/accessEventCatchupContinue.test.js
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { DEFAULT_DEBOUNCE_MS } = require("../../src/services/isapi/isapiEventBackfillCommon");
const db = require("../../src/database/db");
const { fetchAcsEvents, ACS_EVENT_INCOMPLETE } = require("../../src/services/accessControl/isapiAcsEventQuery");

function mockCatchup(t, availableThrough, initialCursor = { serial_no: 100 }) {
  const base = "../../src/services/accessControl/";
  const entry = require.resolve(base + "isapiAccessEventCatchupService");
  const devices = require(base + "accessControlService");
  const query = require(base + "isapiAcsEventQuery");
  const persistence = require(base + "isapiAccessEventPersistence");
  const saved = new Set([100]);
  const ranges = [];
  let cursor = initialCursor;
  t.mock.method(db, "query", async (sql, params) => {
    assert.match(sql, /isapi_access_catchup_cursors/);
    if (sql.startsWith("SELECT")) return cursor ? [cursor] : [];
    cursor = { serial_no: sql.startsWith("INSERT") ? params[1] : params[0] };
    return [cursor];
  });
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
  const restart = () => {
    delete require.cache[entry];
    return require(entry);
  };
  t.after(() => { delete require.cache[entry]; });
  return { ...restart(), restart, saved, ranges };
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

test("restart resumes the saved catchup position before a newer live event", async (t) => {
  const { restart, saved, ranges } = mockCatchup(t, 103);
  saved.add(103);
  const service = restart();
  assert.equal(await service.primeAccessEventCatchup(1), 100);
  service.scheduleAccessEventCatchup({ deviceId: 1 });
  const deadline = Date.now() + 6000;
  while (saved.size < 4 && Date.now() < deadline) await delay(25);
  assert.deepEqual(ranges, [[101, 400]]);
  assert.equal(await restart().primeAccessEventCatchup(1), 103);
});

test("first initialization rechecks a preceding span of existing events", async (t) => {
  const { primeAccessEventCatchup, saved } = mockCatchup(t, 900, null);
  saved.add(900);
  assert.equal(await primeAccessEventCatchup(1), 600);
  saved.add(901);
  assert.equal(await primeAccessEventCatchup(1), 600);
});

test("a catch-up search follows short pages beyond the old 10-page boundary", async () => {
  const pages = [];
  const client = { request: async ({ data: { AcsEventCond: condition } }) => {
    const page = condition.searchResultPosition;
    pages.push(page);
    return { data: { AcsEvent: {
      responseStatusStrg: page === 10 ? "OK" : "MORE",
      InfoList: [{ serialNo: page + 1 }],
    } } };
  } };
  const rows = await fetchAcsEvents(client, { maxPages: 12, requireComplete: true });
  assert.equal(rows.at(-1).serialNo, 11);
  assert.deepEqual(pages, Array.from({ length: 11 }, (_, index) => index));
});

test("a catch-up search cannot report success when the device still has more pages", async () => {
  const client = { request: async () => ({ data: { AcsEvent: {
    responseStatusStrg: "MORE",
    InfoList: [{ serialNo: 1 }],
  } } }) };
  await assert.rejects(
    fetchAcsEvents(client, { maxPages: 1, requireComplete: true }),
    { code: ACS_EVENT_INCOMPLETE },
  );
  const emptyPage = { request: async () => ({ data: { AcsEvent: {
    responseStatusStrg: "MORE", InfoList: [],
  } } }) };
  await assert.rejects(fetchAcsEvents(emptyPage, { requireComplete: true }), { code: ACS_EVENT_INCOMPLETE });
  assert.equal((await fetchAcsEvents(client, { maxPages: 1 })).length, 1);
});
