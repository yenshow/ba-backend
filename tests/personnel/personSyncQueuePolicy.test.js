/**
 * 雙管線排隊／地點 single-flight（mock，不需實機）
 *
 *   node --test tests/personnel/personSyncQueuePolicy.test.js
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setImmediate: flush } = require("node:timers/promises");

const db = require("../../src/database/db");
const store = require("../../src/services/personnel/personSyncJobStore");
const jobs = require("../../src/services/personnel/personSyncJobService");
const elevatorJobs = require("../../src/services/elevator/elevatorFloorSyncJobService");
const conflictWait = require("../../src/services/personnel/personSyncJobConflictWait");
const vehiclePlateSync = require("../../src/services/vehicleAccess/vehiclePlateSyncService");

test("progressTouchesLocation matches grant／revoke／current／touch", () => {
  assert.equal(
    conflictWait.progressTouchesLocation(
      { grantLocationIds: [3, 5], revokeLocationIds: [] },
      5,
    ),
    true,
  );
  assert.equal(
    conflictWait.progressTouchesLocation(
      { revokeLocationIds: [9], grantLocationIds: [] },
      9,
    ),
    true,
  );
  assert.equal(
    conflictWait.progressTouchesLocation({ currentLocationId: 12 }, 12),
    true,
  );
  assert.equal(
    conflictWait.progressTouchesLocation({ touchLocationIds: [7] }, 7),
    true,
  );
  assert.equal(
    conflictWait.progressTouchesLocation({ grantLocationIds: [1] }, 99),
    false,
  );
});

for (const [type, locationId, start] of [
  ["sync_location", 12, () => jobs.startSyncLocationJob(12)],
  ["elevator_sync_location", 8, () => elevatorJobs.startLocationSyncJob(8, 1)],
]) {
  test(`${type} reuses the job selected inside the location transaction`, async (t) => {
    const query = t.mock.fn(async (sql, params) => {
      if (sql.includes("pg_advisory_xact_lock")) return [];
      assert.match(sql, /SELECT job_id/);
      assert.deepEqual(params, [type, locationId]);
      return [{ job_id: "existing_job" }];
    });
    t.mock.method(db, "transaction", async (callback) => callback(query));
    assert.deepEqual(await start(), { jobId: "existing_job", reused: true });
    assert.equal(query.mock.callCount(), 2);
  });
}

test("waitForConflictingPersonSyncJobs times out with 409 when person_sync touches location", async (t) => {
  const db = require("../../src/database/db");
  t.mock.method(db, "query", async () => [
    {
      job_id: "personsync_busy",
      progress: { personId: 1, grantLocationIds: [44], revokeLocationIds: [] },
    },
  ]);

  await assert.rejects(
    () => conflictWait.waitForConflictingPersonSyncJobs(44, { timeoutMs: 50 }),
    (err) => {
      assert.equal(err?.statusCode, 409);
      assert.match(String(err?.message || ""), /人員同步進行中/);
      return true;
    },
  );
});

test("waitForConflictingLocationJobs times out with 409", async (t) => {
  const db = require("../../src/database/db");
  t.mock.method(db, "query", async () => [
    { job_id: "syncloc_1", job_type: "sync_location", location_id: 3, status: "running" },
  ]);

  await assert.rejects(
    () => conflictWait.waitForConflictingLocationJobs([3], { timeoutMs: 50 }),
    (err) => {
      assert.equal(err?.statusCode, 409);
      assert.match(String(err?.message || ""), /地點同步進行中/);
      return true;
    },
  );
});

test("sync_location worker waits for conflicting person_sync before syncLocation", async (t) => {
  let waited = false;
  t.mock.method(store, "createOrReuseLocationScopedJob", async ({ jobId }) => ({ jobId, reused: false }));
  t.mock.method(store, "updateJob", async () => ({}));
  t.mock.method(store, "replaceWarnings", async () => {});
  t.mock.method(conflictWait, "waitForConflictingPersonSyncJobs", async (locId) => {
    assert.equal(locId, 55);
    waited = true;
  });

  const db = require("../../src/database/db");
  t.mock.method(db, "query", async () => []);

  const { jobId } = await jobs.startSyncLocationJob(55);
  assert.match(String(jobId), /^syncloc_/);
  // allow background worker to run wait + fail fast on no devices
  for (let i = 0; i < 20 && !waited; i += 1) await flush();
  assert.equal(waited, true);
});

test("syncPlatesForLocation waits for conflicting person_sync first", async (t) => {
  let waited = false;
  t.mock.method(conflictWait, "waitForConflictingPersonSyncJobs", async (locId) => {
    assert.equal(locId, 77);
    waited = true;
  });
  const db = require("../../src/database/db");
  t.mock.method(db, "query", async () => []);

  const out = await vehiclePlateSync.syncPlatesForLocation(77);
  assert.equal(waited, true);
  assert.equal(out.status, "skipped");
});
