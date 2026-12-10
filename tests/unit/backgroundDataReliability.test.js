const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const db = require("../../src/database/db");

test("a failed archive publishes no final file and a later run fills only missing dates", async (t) => {
  const config = require("../../src/services/backup/backupConfig");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ba-archive-"));
  t.after(async () => {
    for (const file of await fs.readdir(root)) await fs.unlink(path.join(root, file));
    await fs.rmdir(root);
  });
  t.mock.method(config, "getBackupConfig", () => ({
    directories: { root },
    retention: { archiveAfterDays: 1, onlineRetentionDays: 365 },
  }));
  const service = require("../../src/services/backup/backupService");
  const retention = {
    archiveStartDate: new Date("2026-01-01T00:00:00+08:00"),
    archiveBeforeDate: new Date("2026-01-03T00:00:00+08:00"),
    timezone: "Asia/Taipei",
  };
  const firstDay = path.join(root, "events_2026-01-01.csv");
  const secondDay = path.join(root, "events_2026-01-02.csv");
  await fs.writeFile(firstDay, "id,time\n1,2026-01-01\n");
  await fs.writeFile(secondDay, "id,time\n2,");

  const loadRows = t.mock.fn(async () => [{ time: "2026-01-02T00:00:00+08:00", id: 2 }]);
  const options = { tableName: "events", dateField: "time", loadRows };
  const rename = fs.rename;
  t.mock.method(fs, "rename", async () => { throw new Error("simulated publish failure"); });
  const failed = await service.archivePendingDays(options, retention);
  assert.equal(failed.success, false);
  assert.deepEqual(failed.failedDays, ["2026-01-02"]);
  assert.equal(await fs.readFile(secondDay, "utf8"), "id,time\n2,");
  assert.equal((await fs.readdir(root)).length, 2);

  fs.rename.mock.restore();
  assert.equal(fs.rename, rename);
  const retried = await service.archivePendingDays(options, retention);
  assert.equal(retried.success, true);
  assert.equal(retried.count, 1);
  assert.equal(service.validateBackup(secondDay), true);
  await service.archivePendingDays(options, retention);
  assert.equal(loadRows.mock.callCount(), 2);
  assert.deepEqual(loadRows.mock.calls[0].arguments, [
    retention.archiveBeforeDate, new Date("2026-01-02T00:00:00+08:00"),
  ]);

  const book = await service.archiveTableByDay({
    tableName: "workbook",
    dateField: "time",
    rows: [{ time: "2026-01-02T00:00:00+08:00" }],
    csvTransform: () => ({ sections: [{ headers: ["id"], rows: [{ id: 1 }] }] }),
  });
  assert.equal(book.success, true);
  assert.equal(book.count, 1);
  assert.equal(service.validateBackup(book.files.csv[0]), true);

  let ranges = 0;
  const sparse = await service.archivePendingDays({
    ...options,
    tableName: "sparse",
    loadRows: async (_end, start) => {
      if (++ranges === 1) throw new Error("simulated source query failure");
      return [{ time: start, id: 3 }];
    },
  }, { ...retention, archiveBeforeDate: new Date("2026-01-09T00:00:00+08:00") });
  assert.equal(ranges, 2);
  assert.equal(sparse.success, false);
  assert.equal(sparse.failedDays.length, 7);
  assert.equal(sparse.count, 1);
  assert.match(sparse.files.csv[0], /sparse_2026-01-08\.csv$/);
});

test("full operational export goes past 5000 rows with an exact timestamp and row id", async (t) => {
  const { ADAPTERS } = require("../../src/services/externalIntegration/eventAdapters");
  const cursorTime = "2026-01-01T04:00:00.123456Z";
  const row = (id) => ({
    id, event_time_text: cursorTime,
  });
  let reads = 0;
  t.mock.method(db, "query", async (sql, params) => {
    assert.equal(params.at(-1), 5000);
    reads += 1;
    if (reads === 1) return Array.from({ length: 5000 }, (_, index) => row(index + 1));
    assert.match(sql, /\(e.created_at, e.id\) > /);
    assert.deepEqual(params.slice(-3), [cursorTime, 5000, 5000]);
    return [row(5001)];
  });
  const events = await ADAPTERS.operational.fetchForExport({
    startTime: "2026-01-01", endTime: "2026-01-02", limit: null,
  });
  assert.equal(events.length, 5001);
  assert.equal(events.at(-1).id, 5001);
  assert.equal(events.at(-1).timestamp, cursorTime);
  assert.equal(reads, 2);
});

test("door and face sync continue independently after a shared timestamp", async (t) => {
  const { ADAPTERS } = require("../../src/services/externalIntegration/eventAdapters");
  const cursorTsText = "2026-01-01T04:00:00.123456Z";
  const cursorEventId = "9007199254740993";
  const query = t.mock.method(db, "query", async () => []);
  for (const cursorSourceKind of ["door", "face"]) {
    await ADAPTERS.access_control.fetchForSync({
      cursorTsText, cursorEventId, cursorSourceKind, limit: 5,
    });
  }
  const reads = query.mock.calls.map(({ arguments: args }) => args)
    .filter(([sql]) => sql.includes("event_time_text"));
  assert.equal(reads.length, 4);
  assert.match(reads[0][0], /FROM isapi_access_events/);
  assert.match(reads[0][0], /\(e.event_time, e.id\) > /);
  assert.deepEqual(reads[0][1].slice(0, 2), [cursorTsText, cursorEventId]);
  assert.match(reads[1][0], /e.event_time >= /);
  assert.match(reads[2][0], /e.event_time > /);
  assert.match(reads[3][0], /\(e.event_time, e.id\) > /);
});

test("record export preserves delimiter, quoting and row counts through its service entry point", async (t) => {
  const { runRecordExportRule } = require("../../src/services/externalIntegration/recordExportService");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ba-export-"));
  t.after(async () => {
    for (const file of await fs.readdir(dir)) await fs.unlink(path.join(dir, file));
    await fs.rmdir(dir);
  });
  t.mock.method(db, "query", async (sql, params) => {
    if (sql.includes("FROM active_record_export_rules")) {
      return [{ enabled: true, event_type: "operational", local_dir: dir,
        storage_type: "local", schedule_freq: "daily", output_format: "txt",
        column_delimiter: "-]", filename_prefix: "fixture", date_format: "yyyyMMdd", time_format: "HHmm" }];
    }
    if (sql.includes("FROM record_export_field_mappings")) {
      return [{ field_key: "summary", header_label: "note" }, { field_key: "source", header_label: "src" }];
    }
    if (sql.startsWith("INSERT")) return [{ id: 1 }];
    assert.match(sql, /success = TRUE/);
    assert.equal(params[1], 2);
    return [];
  });
  t.mock.method(db, "transaction", async (callback) => callback(async (sql) =>
    sql.startsWith("SET TRANSACTION") ? [] : [
      { id: "1", message: "A", source: "B" },
      { id: "2", message: "dash-\n\"", source: "C" },
    ],
  ));
  const result = await runRecordExportRule(1);
  assert.equal(result.rowCount, 2);
  assert.equal(await fs.readFile(result.filePath, "utf8"), 'note-]src\nA-]B\n"dash-\n"""-]C\n');
});

test("concurrent roll-call requests share one reconciliation and a later request runs again", async (t) => {
  const rollCall = require("../../src/services/rollCall/rollCallService");
  const gate = Promise.withResolvers();
  const read = t.mock.method(db, "query", async () => { await gate.promise; return []; });
  const requests = Array.from({ length: 12 }, () => rollCall.reconcileTodayQueued());
  assert.equal(read.mock.callCount(), 1);
  gate.resolve();
  await Promise.all(requests);
  assert.equal(read.mock.callCount(), 1);
  await rollCall.reconcileTodayQueued();
  assert.equal(read.mock.callCount(), 2);
});
