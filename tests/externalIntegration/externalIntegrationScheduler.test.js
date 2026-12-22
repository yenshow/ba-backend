const assert = require("node:assert/strict");
const { test } = require("node:test");
const license = require("../../src/services/license/licenseService");
const recordExport = require("../../src/services/externalIntegration/recordExportService");
const { startRecordExport } = require("../../src/services/externalIntegration/externalIntegrationSchedulers");

const flush = () => new Promise((resolve) => setImmediate(resolve));
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function installScheduler(t, now, loadRules) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(now) });
  t.mock.method(license, "getEffectiveLicensedFeatures", async () => ["people_counting"]);
  t.mock.method(recordExport, "listScheduledRules", loadRules);
  const run = t.mock.method(recordExport, "runRecordExportRule", async () => ({ ok: true }));
  const scheduler = startRecordExport();
  t.after(() => scheduler.stop());
  return run;
}

test("monthly exports wait until their due date beyond the Node timer limit", async (t) => {
  const now = "2026-01-01T16:01:00.000Z";
  const due = "2026-01-31T16:00:00.000Z";
  const run = installScheduler(t, now, async () => [{
    id: 1, event_type: "access_control", schedule_freq: "monthly", schedule_day: 1, export_time: "00:00",
  }]);
  await flush();
  t.mock.timers.tick(MAX_TIMER_DELAY_MS);
  await flush();
  assert.equal(run.mock.callCount(), 0);

  t.mock.timers.tick(Date.parse(due) - Date.parse(now) - MAX_TIMER_DELAY_MS);
  await flush();
  assert.equal(run.mock.callCount(), 1);
});

test("a transient failure loading rules retries and restores scheduling", async (t) => {
  let loads = 0;
  const run = installScheduler(t, "2026-01-01T16:00:00Z", async () => {
    loads += 1;
    if (loads === 1) throw new Error("connection reset");
    return [{ id: 2, event_type: "access_control", schedule_freq: "daily", export_time: "00:02" }];
  });
  await flush();
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(loads, 2);

  t.mock.timers.tick(90_000);
  await flush();
  assert.equal(run.mock.callCount(), 1);
});
