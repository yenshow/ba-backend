const assert = require("node:assert/strict");
const { randomBytes, randomInt } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { Pool } = require("pg");
const db = require("../../src/database/db");
const config = require("../../src/config");
const registry = require("../../src/services/externalIntegration/eventTypeRegistry");
const license = require("../../src/services/license/licenseService");
const { ensureRecordExportRunTracking } = require("../../src/database/schemaPatches");

test("interval changes preserve earlier events and a published batch survives a failed completion", async (t) => {
  const schema = `record_export_test_${randomBytes(8).toString("hex")}`;
  const catalog = new Pool(config.database);
  const isolated = new Pool({ ...config.database, options: `-c search_path=${schema}` });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ba-record-export-test-"));
  let schemaCreated = false;
  t.after(async () => {
    await isolated.end();
    try {
      if (schemaCreated) await catalog.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await catalog.end();
      for (const file of await fs.readdir(directory)) await fs.unlink(path.join(directory, file));
      await fs.rmdir(directory);
    }
  });
  await catalog.query(`CREATE SCHEMA ${schema}`);
  schemaCreated = true;
  await isolated.query(`
    CREATE TABLE record_export_rules (
      id integer PRIMARY KEY, enabled boolean, archived_at timestamptz, event_type text, filter_json jsonb,
      filename_prefix text, date_format text, time_format text, output_format text, column_delimiter text,
      include_header boolean, schedule_freq text, schedule_day integer, export_interval_seconds integer,
      storage_type text, local_dir text, name text, export_time time, updated_at timestamptz,
      sftp_host text, sftp_port integer, sftp_username text, sftp_password_enc text, sftp_remote_dir text
    );
    CREATE TABLE record_export_run_logs (
      id bigserial PRIMARY KEY, rule_id integer REFERENCES record_export_rules(id), success boolean DEFAULT FALSE,
      started_at timestamptz DEFAULT CURRENT_TIMESTAMP, finished_at timestamptz, row_count integer DEFAULT 0,
      file_paths text[] DEFAULT ARRAY[]::text[], error_message text
    );
    CREATE TABLE record_export_rule_groups (rule_id integer, group_id integer);
    CREATE TABLE person_groups (id integer PRIMARY KEY);
    CREATE TABLE record_export_field_mappings (
      id serial PRIMARY KEY, rule_id integer, field_key text, header_label text, format text, sort_order integer,
      UNIQUE (rule_id, field_key)
    );
  `);
  await ensureRecordExportRunTracking(isolated);
  await ensureRecordExportRunTracking(isolated);

  const ruleId = randomInt(1_000_000_000, 2_000_000_000);
  const now = Date.now();
  const lastEnd = new Date(now - 61 * 60_000);
  const punches = [9, 13, 16].map((id) => ({ id, time: new Date(now - 32 * 60_000 + id * 1000) }));
  await isolated.query(
    `INSERT INTO record_export_rules (
       id, enabled, event_type, filename_prefix, date_format, time_format, output_format,
       column_delimiter, include_header, schedule_freq, export_interval_seconds, storage_type, local_dir
     ) VALUES ($1, TRUE, 'access_control', 'Export_Record', 'yyyyMMdd', 'HHmmss', 'txt',
               E'\\t', FALSE, 'interval', 3600, 'local', $2)`,
    [ruleId, directory],
  );
  await isolated.query(
    `INSERT INTO record_export_run_logs (rule_id, run_kind, window_start, window_end, success)
     VALUES ($1, 'interval', $2, $3, TRUE)`,
    [ruleId, new Date(lastEnd.getTime() - 3600_000), lastEnd],
  );
  await isolated.query("INSERT INTO record_export_rule_groups VALUES ($1, 77)", [ruleId]);
  t.mock.method(db.pool, "connect", isolated.connect.bind(isolated));
  t.mock.method(db.pool, "query", isolated.query.bind(isolated));
  t.mock.method(license, "getEffectiveLicensedFeatures", async () => ["people_counting"]);
  const fetchEvents = t.mock.fn(async ({ startTime, endTime }) =>
    punches.filter(({ time }) => startTime <= time && time < endTime),
  );
  t.mock.method(registry, "getAdapter", () => ({
    fetchForExport: fetchEvents,
    mapValue: (event) => event.id,
    validateFilter: (filter) => filter,
    getFieldByKey: () => ({ label: "ID" }),
  }));
  const service = require("../../src/services/externalIntegration/recordExportService");
  await service.upsertRule(ruleId, {
    name: "Test access export", enabled: true, eventType: "access_control", filenamePrefix: "Export_Record",
    dateFormat: "yyyyMMdd", timeFormat: "HHmmss", outputFormat: "txt", includeHeader: false,
    scheduleFreq: "interval", exportIntervalSeconds: 1800, storageType: "local", localDir: directory,
    fields: [{ fieldKey: "id", headerLabel: "ID" }], filter: { groupIds: [] },
  });
  const [scheduled] = await service.listScheduledRules();
  assert.equal(scheduled.export_interval_seconds, 1800);
  assert.equal(scheduled.interval_exported_through.toISOString(), lastEnd.toISOString());

  const rename = fs.rename;
  const interrupted = t.mock.method(fs, "rename", async (staging, output) => {
    await rename(staging, output);
    throw new Error("simulated interruption after file publication");
  });

  await assert.rejects(service.runRecordExportRule(ruleId), /simulated interruption/);
  const failed = await service.listRuleRuns(ruleId);
  assert.equal(failed.exportedThrough.toISOString(), lastEnd.toISOString());
  assert.equal(failed.runs[0].windowStart.toISOString(), lastEnd.toISOString());
  assert.equal(failed.runs[0].success, false);
  const files = await fs.readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0], /^Export_Record_\d{8}_\d{6}\.txt$/);
  assert.equal(await fs.readFile(path.join(directory, files[0]), "utf8"), "9\n13\n16\n");

  interrupted.mock.restore();
  const recovered = await service.runRecordExportRule(ruleId);
  assert.equal(recovered.runId, failed.runs[0].id);
  assert.equal(recovered.rowCount, 3);
  assert.deepEqual(await fs.readdir(directory), files);
  assert.equal(fetchEvents.mock.callCount(), 1);

  const completed = await service.listRuleRuns(ruleId);
  assert.equal(completed.exportedThrough.toISOString(), failed.runs[0].windowEnd.toISOString());
  await new Promise((resolve) => setTimeout(resolve, 10));
  const empty = await service.runRecordExportRule(ruleId);
  assert.equal(empty.skippedEmpty, true);
  const afterEmpty = await service.listRuleRuns(ruleId);
  assert.equal(afterEmpty.runs[0].windowStart.toISOString(), completed.exportedThrough.toISOString());
  assert.equal(afterEmpty.exportedThrough.toISOString(), afterEmpty.runs[0].windowEnd.toISOString());

  const window = { start: punches[0].time.toISOString(), end: new Date(now - 31 * 60_000).toISOString() };
  const backfill = await service.backfillRule(ruleId, window);
  assert.equal(backfill.rowCount, 3);
  assert.equal((await service.backfillRule(ruleId, window)).alreadyCompleted, true);
  assert.equal((await service.listRuleRuns(ruleId)).exportedThrough.toISOString(), afterEmpty.exportedThrough.toISOString());
  assert.equal((await fs.readdir(directory)).length, 2);

  const lateAt = lastEnd.getTime() + 10_000;
  const lateWindow = { start: new Date(lateAt).toISOString(), end: new Date(lateAt + 1000).toISOString() };
  const emptyBackfill = await service.backfillRule(ruleId, lateWindow);
  assert.equal(emptyBackfill.skippedEmpty, true);
  punches.push({ id: 42, time: new Date(lateAt) }, { id: 43, time: new Date(lateAt + 1000) });
  const lateBackfill = await service.backfillRule(ruleId, lateWindow);
  assert.notEqual(lateBackfill.runId, emptyBackfill.runId);
  assert.equal(lateBackfill.rowCount, 1);
  assert.equal(await fs.readFile(lateBackfill.filePath, "utf8"), "42\n");
  assert.equal((await service.backfillRule(ruleId, lateWindow)).runId, lateBackfill.runId);

  await isolated.query("UPDATE record_export_rules SET filter_json = $2 WHERE id = $1", [ruleId, { groupIds: [20] }]);
  await assert.rejects(service.backfillRule(ruleId, {
    start: lateWindow.start, end: new Date(lateAt + 2000).toISOString(),
  }), /ID 20/);
  const withMissingGroup = await service.listRuleRuns(ruleId);
  assert.equal(withMissingGroup.runs[0].success, false);
  assert.match(withMissingGroup.runs[0].errorMessage, /ID 20/);
  assert.equal((await fs.readdir(directory)).length, 3);
});
