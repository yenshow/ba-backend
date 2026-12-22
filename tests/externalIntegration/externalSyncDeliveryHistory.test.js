const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { test } = require("node:test");
const { Pool } = require("pg");
const db = require("../../src/database/db");
const config = require("../../src/config");
const registry = require("../../src/services/externalIntegration/eventTypeRegistry");
const { encryptSecret } = require("../../src/utils/secretCrypto");
const ensureExternalAccessSyncSchema = require("../../src/database/externalAccessSyncSchema");
const { DateTime } = require("luxon");
const { loadAccessDelivery, previewLateAccessDay } = require("../../src/services/externalIntegration/externalAccessSync");
const {
  getDeliveryHistory, withDeliveryLock, completeDelivery, failDelivery,
} = require("../../src/services/externalIntegration/externalSyncDelivery");

test("sync history distinguishes running, interrupted and pending deliveries", async (t) => {
  const schema = `external_history_test_${randomBytes(8).toString("hex")}`;
  const catalog = new Pool(config.database);
  const isolated = new Pool({ ...config.database, options: `-c search_path=${schema}` });
  let schemaCreated = false;
  t.after(async () => {
    await isolated.end();
    try {
      if (schemaCreated) await catalog.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await catalog.end();
    }
  });
  await catalog.query(`CREATE SCHEMA ${schema}`);
  schemaCreated = true;
  await isolated.query(`
    CREATE TABLE external_sync_configs (
      id integer PRIMARY KEY, event_type text, cursor_ts timestamptz, cursor_event_id bigint, cursor_source_kind text,
      db_type text, host text, port integer, database_name text, username text, password_enc text,
      target_table text, options_json jsonb, archived_at timestamptz
    );
    CREATE VIEW active_external_sync_configs AS SELECT * FROM external_sync_configs WHERE archived_at IS NULL;
    CREATE TABLE external_sync_run_logs (
      id bigserial PRIMARY KEY, config_id integer REFERENCES external_sync_configs(id),
      started_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP, finished_at timestamptz,
      row_count integer NOT NULL DEFAULT 0, success boolean NOT NULL DEFAULT FALSE,
      pending_delivery jsonb, error_message text
    );
    CREATE TABLE external_sync_field_mappings (
      id bigserial PRIMARY KEY, config_id integer, field_key text, target_column text, format text, sort_order integer
    );
    CREATE TABLE target_access (employee_id text NOT NULL);
    CREATE TABLE isapi_access_events (id bigserial PRIMARY KEY, device_id integer, event_time timestamptz NOT NULL);
    CREATE TABLE isapi_face_contrast_events (id bigserial PRIMARY KEY, device_id integer, event_time timestamptz NOT NULL);
  `);
  await ensureExternalAccessSyncSchema(isolated);
  await ensureExternalAccessSyncSchema(isolated);
  // Use a unique event key so exercising the advisory lock cannot interrupt actual sync schedules.
  const type = schema;
  const progress = new Date("2026-12-01T00:00:00.000Z");
  await isolated.query("INSERT INTO external_sync_configs (id, event_type, cursor_ts) VALUES (1, $1, $2)", [type, progress]);
  await isolated.query(`
    INSERT INTO external_sync_run_logs (config_id, started_at, finished_at, row_count, success)
    VALUES (1, clock_timestamp() - interval '1 day', clock_timestamp() - interval '1 day', 9, TRUE);
    INSERT INTO external_sync_run_logs (config_id, started_at, finished_at, error_message)
    SELECT 1, clock_timestamp(), clock_timestamp(), 'database unavailable' FROM generate_series(1, 20);
  `);
  const { rows: [pending] } = await isolated.query(
    "INSERT INTO external_sync_run_logs (config_id, row_count, pending_delivery) VALUES (1, 2, $1) RETURNING id",
    [{ target: { host: "internal-test.example" }, cursor: { timestamp: progress.toISOString() } }],
  );
  t.mock.method(db.pool, "connect", isolated.connect.bind(isolated));
  t.mock.method(db.pool, "query", isolated.query.bind(isolated));

  const paused = await getDeliveryHistory(type);
  assert.equal(paused.syncedThrough.toISOString(), progress.toISOString());
  assert.equal(paused.lastSuccess.rowCount, 9);
  assert.equal(paused.runs.length, 20);
  assert.equal(paused.runs[0].status, "pending_confirmation");
  assert.equal(paused.runs[1].status, "failed");
  assert.deepEqual(paused.pendingConfirmation, { id: pending.id, rowCount: 2 });
  assert.doesNotMatch(JSON.stringify(paused), /internal-test/);

  await withDeliveryLock(type, async (query) => {
    const running = await getDeliveryHistory(type);
    assert.equal(running.runs[0].status, "running");
    assert.equal(running.pendingConfirmation, null);
    await query("UPDATE external_sync_run_logs SET pending_delivery = NULL WHERE id = $1", [pending.id]);
  }, () => assert.fail("isolated delivery lock already held"));
  assert.equal((await getDeliveryHistory(type)).runs[0].status, "interrupted");

  const { rows: [empty] } = await isolated.query("INSERT INTO external_sync_run_logs (config_id) VALUES (1) RETURNING id");
  await completeDelivery(isolated.query.bind(isolated), empty.id, 0, null);
  const completed = await getDeliveryHistory(type);
  assert.equal(completed.runs[0].status, "empty");
  assert.equal(completed.lastSuccess.rowCount, 0);
  assert.equal(completed.syncedThrough.toISOString(), progress.toISOString());

  await t.test("a rejected PostgreSQL mapping keeps the cursor and permits a successful retry", async (t) => {
    const target = `${schema}.target_access`;
    const { host, port, database, user, password } = config.database;
    await isolated.query(
      `UPDATE external_sync_configs
       SET db_type = 'postgres', host = $1, port = $2, database_name = $3,
           username = $4, password_enc = $5, target_table = $6
       WHERE id = 1`,
      [host, port, database, user, encryptSecret(password), target],
    );
    await isolated.query(
      `INSERT INTO external_sync_field_mappings (config_id, field_key, target_column, sort_order)
       VALUES (1, 'employeeId', 'employee_id', 0), (1, 'mask', 'mask', 1)`,
    );
    const events = [
      { id: "1", timestamp: "2026-12-01T00:01:00Z", sourceKind: "door", employeeId: "A" },
      { id: "2", timestamp: "2026-12-01T00:02:00Z", sourceKind: "door", employeeId: "B", mask: "N" },
    ];
    const adapter = registry.getAdapter("access_control");
    t.mock.method(registry, "requireEventType", (key) => key);
    t.mock.method(registry, "getAdapter", () => ({
      ...adapter,
      fetchForSync: async () => ({ events, cursorEvent: events.at(-1) }),
    }));
    const { runExternalSyncOnce, testExternalDbConnection } = require("../../src/services/externalIntegration/externalSyncService");
    const probe = { dbType: "postgres", host, port, database, username: user, password, targetTable: target, columns: ["employee_id", "mask"] };
    await assert.rejects(testExternalDbConnection(probe), /column "mask"/);

    await assert.rejects(runExternalSyncOnce(type), { code: "42703" });
    const rejected = await getDeliveryHistory(type);
    assert.equal(rejected.runs[0].status, "failed");
    assert.match(rejected.runs[0].errorMessage, /column "mask"/);
    assert.equal(rejected.pendingConfirmation, null);
    assert.equal(rejected.syncedThrough.toISOString(), progress.toISOString());
    assert.deepEqual((await isolated.query("SELECT * FROM target_access")).rows, []);

    await isolated.query("ALTER TABLE target_access ADD COLUMN mask text");
    assert.equal((await testExternalDbConnection(probe)).targetChecked, true);
    await isolated.query("CREATE TABLE ÄBC (mask text)");
    assert.equal((await testExternalDbConnection({ ...probe, targetTable: `${schema}.ÄBC`, columns: ["mask"] })).targetChecked, true);
    assert.equal((await testExternalDbConnection({ ...probe, eventType: type, password: "" })).targetChecked, true);
    await assert.rejects(testExternalDbConnection({ ...probe, eventType: type, password: "", database: "different_database" }), /資料庫密碼/);
    assert.equal((await runExternalSyncOnce(type)).rowCount, 2);
    assert.deepEqual((await isolated.query("SELECT * FROM target_access ORDER BY employee_id")).rows, [
      { employee_id: "A", mask: "" },
      { employee_id: "B", mask: "N" },
    ]);
    assert.equal((await getDeliveryHistory(type)).syncedThrough.toISOString(), "2026-12-01T00:02:00.000Z");

    for (let i = 0; i < 14; i += 1) {
      await isolated.query(`ALTER TABLE target_access ADD COLUMN extra_${i} text`);
      await isolated.query("INSERT INTO external_sync_field_mappings (config_id, field_key, target_column, sort_order) VALUES (1, 'employeeId', $1, $2)", ["extra_" + i, i + 2]);
    }
    events.splice(0, events.length, ...Array.from({ length: 3751 }, (_, index) => ({
      id: String(index + 3), timestamp: "2026-12-02T00:00:00Z", sourceKind: "door",
      employeeId: index === 3750 ? "last_bad" : "bulk",
    })));
    await isolated.query("ALTER TABLE target_access ADD CONSTRAINT valid_employee CHECK (employee_id <> 'last_bad')");
    await assert.rejects(runExternalSyncOnce(type), { code: "23514" });
    assert.equal((await isolated.query("SELECT count(*) FROM target_access")).rows[0].count, "2");
    assert.equal((await getDeliveryHistory(type)).pendingConfirmation, null);
    assert.equal((await getDeliveryHistory(type)).syncedThrough.toISOString(), "2026-12-01T00:02:00.000Z");
    await isolated.query("ALTER TABLE target_access DROP CONSTRAINT valid_employee");
    assert.equal((await runExternalSyncOnce(type)).rowCount, 3751);
    assert.equal((await isolated.query("SELECT count(*) FROM target_access")).rows[0].count, "3753");
  });

  const { rows: [uncertain] } = await isolated.query(
    "INSERT INTO external_sync_run_logs (config_id, pending_delivery) VALUES (1, '{}'::jsonb) RETURNING id",
  );
  await failDelivery(isolated.query.bind(isolated), uncertain.id, { code: "ECONNRESET", message: "connection lost" }, "postgres");
  assert.equal((await getDeliveryHistory(type)).pendingConfirmation.id, uncertain.id);
  await failDelivery(isolated.query.bind(isolated), uncertain.id, { code: "42703", message: "local commit failed" }, null);
  assert.equal((await getDeliveryHistory(type)).pendingConfirmation.id, uncertain.id);

  await t.test("late raw events are consumed, while daily delivery waits for a closed day", async () => {
    const query = isolated.query.bind(isolated);
    const zone = "Asia/Taipei";
    const today = DateTime.now().setZone(zone).startOf("day");
    const yesterday = today.minus({ days: 1 });
    const yesterdayAt = yesterday.plus({ hours: 12 });
    await query("INSERT INTO external_sync_configs (id, event_type) VALUES (2, 'access_control')");
    const mockAdapter = {
      fetchQueuedEvents: async (entries) => entries.map((entry) => ({ id: entry.source_id, timestamp: entry.timestamp })),
      fetchForExport: async ({ startTime, endTime, query: read }) => {
        const rows = await read(
          "SELECT event_time FROM isapi_access_events WHERE event_time >= ? AND event_time < ? ORDER BY event_time",
          [startTime, endTime],
        );
        return rows.length ? [rows[0], rows.at(-1)].map((row) => ({ employeeId: "A", timestamp: row.event_time.toISOString() })) : [];
      },
    };
    const readBatch = async (id, daily) => {
      const client = await isolated.connect();
      try {
        const execute = client.query.bind(client);
        const { rows: [setting] } = await execute("SELECT *, cursor_ts::text AS cursor_ts_text FROM external_sync_configs WHERE id = $1", [id]);
        return await loadAccessDelivery(execute, setting, mockAdapter, { daily, limit: 10 });
      } finally {
        client.release();
      }
    };
    const ack = async (id, batch) => {
      const { rows: [log] } = await query("INSERT INTO external_sync_run_logs (config_id) VALUES ($1) RETURNING id", [id]);
      await completeDelivery(query, log.id, batch.events.length, batch.cursor, batch.progress);
    };
    const addEvent = (stamp, source, device = 1) => query(
      `INSERT INTO ${source === "door" ? "isapi_access_events" : "isapi_face_contrast_events"} (device_id, event_time) VALUES ($1, $2) RETURNING id`,
      [device, stamp.toISO()],
    );
    await addEvent(yesterdayAt, "door");
    const initial = await readBatch(2, false);
    assert.equal(initial.events.length, 1);
    await ack(2, initial);

    const { rows: [lateRaw] } = await addEvent(yesterdayAt.minus({ hours: 3 }), "face");
    const late = await readBatch(2, false);
    assert.equal(late.events[0].id, lateRaw.id);
    await ack(2, late);
    assert.equal((await readBatch(2, false)).events.length, 0);
    const rawHistory = await getDeliveryHistory("access_control");
    assert.equal(rawHistory.syncedThrough.toISOString(), yesterdayAt.toUTC().toISO());

    await query("UPDATE external_sync_configs SET archived_at = CURRENT_TIMESTAMP WHERE id = 2");
    await query("INSERT INTO external_sync_configs (id, event_type) VALUES (3, 'access_control')");
    await addEvent(yesterdayAt.plus({ hours: 1 }), "door");
    await addEvent(today.plus({ seconds: 1 }), "door");
    const closed = await readBatch(3, true);
    assert.equal(closed.progress.workDay, yesterday.toISODate());
    assert.equal(closed.events.length, 2);
    assert.equal(closed.hasMore, false);
    await ack(3, closed);
    assert.equal((await readBatch(3, true)).progress, null);

    await addEvent(yesterdayAt.minus({ hours: 7 }), "door");
    await addEvent(yesterdayAt.plus({ hours: 3 }), "door");
    assert.deepEqual((await readBatch(3, true)).events, []);
    const history = await getDeliveryHistory("access_control");
    assert.deepEqual(history.lateReview, { rowCount: 2, oldestDay: yesterday.toISODate() });
    assert.deepEqual((await previewLateAccessDay(mockAdapter, yesterday.toISODate())).employees, [{
      employeeId: "A",
      firstAt: yesterdayAt.minus({ hours: 7 }).toUTC().toISO(),
      lastAt: yesterdayAt.plus({ hours: 3 }).toUTC().toISO(),
    }]);
    assert.equal((await query("SELECT count(*) FROM external_access_sync_queue WHERE config_id = 3 AND NOT needs_review")).rows[0].count, "1");

    const unreportedDay = yesterday.minus({ days: 1 }).plus({ hours: 8 });
    await addEvent(unreportedDay, "door");
    const noRows = await readBatch(3, true);
    await ack(3, { ...noRows, events: [] });
    await addEvent(unreportedDay.plus({ minutes: 5 }), "door");
    const retryEmptyDay = await readBatch(3, true);
    assert.equal(retryEmptyDay.progress.workDay, unreportedDay.toISODate());
    assert.equal(retryEmptyDay.events.length, 2);
  });
});
