/**
 * Run against a freshly initialized disposable database:
 * node tests/alerts/alertStatusCorrectness.verify.js <test-database>
 */
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const testDatabase = process.argv[2];
if (!testDatabase) throw new Error("Pass the name of a disposable test database");
process.env.DB_NAME = testDatabase;

const db = require("../../src/database/db");
const modbus = require("../../src/services/devices/modbusBatchService");
const deviceConfig = require("../../src/services/devices/modbusDeviceConfig");
const mailer = require("../../src/services/notifications/mailer");
const operationalEvents = require("../../src/services/operationalEvents/operationalEventHooks");

const writes = [];
const emails = [];
let failNextWrite = false;
deviceConfig.resolveModbusDeviceConfig = async () => ({});
modbus.writeCoilValues = async (_address, value) => {
  writes.push(value);
  if (!failNextWrite) return true;
  failNextWrite = false;
  return false;
};
mailer.sendSmtpMailAndClose = async (_smtp, mail) => { emails.push(mail); };
operationalEvents.recordControlWriteEvent = async () => {};

const alertService = require("../../src/services/alerts/alertService");
const alertRules = require("../../src/services/alerts/alertRuleService");
const { checkAndResolveThresholds } = require("../../src/services/monitoring/environmentMonitor");
const { processPendingAlertActions } = require("../../src/services/alerts/alertActionJobs");
const {
  processLinkagesForNewAlert,
  resumePendingLinkageJobs,
} = require("../../src/services/alerts/alertLinkageService");
const { processActiveAlertEmailResends } = require("../../src/services/alerts/alertEmailNotifier");
const { closeAlertsForDailyRollover } = require("../../src/services/alerts/alertStatusStore");

const SOURCE_ID = 999991;
const prefix = randomUUID();
const key = (suffix) => `${prefix}:${suffix}`;

async function insertAlert(dimension, status, updatedAt, ruleId = null) {
  const [alert] = await db.query(
    `INSERT INTO alerts (source, source_id, alert_type, dimension_key, severity, message,
                         status, updated_at, rule_id)
     VALUES ('device', ?, 'offline', ?, 'warning', ?, ?::alert_status,
             COALESCE(?::timestamp, LOCALTIMESTAMP), ?)
     RETURNING *`,
    [SOURCE_ID, dimension, dimension, status, updatedAt ?? null, ruleId],
  );
  return alert;
}

async function checkCursorAndRollover() {
  const stamp = "2026-11-30 05:00:00.123456";
  const first = await insertAlert(key("cursor-active"), "active", stamp);
  const second = await insertAlert(key("cursor-ignored"), "ignored", stamp);
  const request = { source_id: SOURCE_ID, limit: 1 };
  const page = await alertService.getAlerts({
    ...request, after_id: 0, after_updated_at: "2026-11-30T00:00:00",
  });
  assert.deepEqual(page.nextCursor, { afterUpdatedAt: "2026-11-30T05:00:00.123456", afterId: first.id });
  const next = await alertService.getAlerts({
    ...request, after_id: page.nextCursor.afterId, after_updated_at: page.nextCursor.afterUpdatedAt,
  });
  assert.deepEqual(next.alerts.map((a) => a.id), [second.id]);
  assert.equal(next.total, 2);
  assert.match(next.asOf, /\.\d{6}[+-]\d{2}:\d{2}$/);

  const cutoff = await closeAlertsForDailyRollover();
  assert.deepEqual(cutoff.closedAlerts.map((a) => a.id), [first.id, second.id]);
  const jobs = await db.query(
    `SELECT e.payload->>'reason' AS reason, j.action FROM alert_events e
     JOIN alert_action_jobs j ON j.alert_event_id = e.id
     WHERE e.alert_id IN (?, ?) ORDER BY e.alert_id`,
    [first.id, second.id],
  );
  assert.deepEqual(jobs.map((j) => [j.reason, j.action]), [
    ["daily_rollover", "rollover_do"], ["daily_rollover_ignored", "rollover_do"],
  ]);
}

async function checkSeverityAndLinkage(warningRule, criticalRule) {
  const [device] = await db.query(
    `INSERT INTO devices (name, model_id, type_code)
     SELECT ?, id, 'controller' FROM device_models ORDER BY id LIMIT 1 RETURNING id`,
    [key("mock-do")],
  );
  await db.query(
    "INSERT INTO alert_linkages (rule_id, do_device_id, do_address) VALUES (?, ?, 1)",
    [criticalRule, device.id],
  );

  const dimension = key("incident");
  const base = { source: "device", source_id: SOURCE_ID, alert_type: "offline", dimension_key: dimension };
  const created = await alertService.createAlert({
    ...base, severity: "warning", message: "warning", rule_id: warningRule,
  });
  const critical = await alertService.createAlert({
    ...base, severity: "critical", message: "critical", rule_id: criticalRule,
  });
  const lessSevere = await alertService.createAlert({
    ...base, severity: "warning", message: "different warning", rule_id: warningRule,
  });
  assert.equal(created.id, critical.id);
  assert.equal(lessSevere.rule_id, criticalRule);
  assert.equal(lessSevere.severity, "critical");
  assert.equal(lessSevere.message, "critical");
  await processPendingAlertActions();
  assert.deepEqual(writes, [true]);

  const jobGroups = await db.query(
    `SELECT e.event_type, j.rule_id, count(*)::int AS n
     FROM alert_events e JOIN alert_action_jobs j ON j.alert_event_id = e.id
     WHERE e.alert_id = ? GROUP BY e.id, j.rule_id ORDER BY e.id`,
    [created.id],
  );
  assert.deepEqual(jobGroups.map((j) => [j.event_type, j.rule_id, j.n]), [
    ["updated", criticalRule, 1],
  ]);

  const resolve = () => alertService.updateAlertStatus(
    SOURCE_ID, "device", "offline", "resolved", null,
    { dimensionKey: dimension, reason: "recovered" },
  );
  const results = await Promise.allSettled([resolve(), resolve()]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  const [resolved] = await db.query(
    `SELECT count(*)::int AS n FROM alert_events
     WHERE alert_id = ? AND event_type = 'resolved' AND payload->>'reason' = 'recovered'`,
    [created.id],
  );
  assert.equal(resolved.n, 1);
  await processPendingAlertActions();
  assert.deepEqual(writes, [true, false]);
  const late = await processLinkagesForNewAlert(critical);
  assert.equal(late.processed, 0);
  assert.deepEqual(writes, [true, false]);

  await db.query("UPDATE alert_linkages SET auto_off_seconds = 120 WHERE rule_id = ?", [criticalRule]);
  const sharedFirst = await insertAlert(key("shared-first"), "active", null, criticalRule);
  const sharedSecond = await insertAlert(key("shared-second"), "active", null, criticalRule);
  await processLinkagesForNewAlert(sharedFirst);
  await processLinkagesForNewAlert(sharedSecond);
  const writesBeforeRevert = writes.length;
  const makeDue = async (alertId) => {
    await db.query(
      "UPDATE alert_linkage_jobs SET due_at = clock_timestamp() - interval '1 second' WHERE alert_id = ?",
      [alertId],
    );
    await resumePendingLinkageJobs();
  };
  await makeDue(sharedFirst.id);
  assert.equal(writes.length, writesBeforeRevert);
  const [firstJob] = await db.query("SELECT status FROM alert_linkage_jobs WHERE alert_id = ?", [sharedFirst.id]);
  assert.equal(firstJob.status, "superseded");
  await makeDue(sharedSecond.id);
  assert.deepEqual(writes.slice(writesBeforeRevert), [false]);

  const onDemand = await insertAlert(key("on-demand"), "active", null, criticalRule);
  await processLinkagesForNewAlert(onDemand);
  await db.query("UPDATE alert_linkages SET do_output_value = 'off' WHERE rule_id = ?", [criticalRule]);
  const offDemand = await insertAlert(key("off-demand"), "active", null, criticalRule);
  await processLinkagesForNewAlert(offDemand);
  const beforeMixedRevert = writes.length;
  await makeDue(offDemand.id);
  assert.deepEqual(writes.slice(beforeMixedRevert), [true]);
  await makeDue(onDemand.id);
  await db.query("UPDATE alert_linkages SET do_output_value = 'on' WHERE rule_id = ?", [criticalRule]);

  failNextWrite = true;
  const retry = await alertService.createAlert({
    ...base, dimension_key: key("retry"), severity: "critical",
    message: "retry", rule_id: criticalRule,
  });
  await processPendingAlertActions();
  const [failed] = await db.query(
    `SELECT j.* FROM alert_action_jobs j
     JOIN alert_events e ON e.id = j.alert_event_id WHERE e.alert_id = ? AND j.action = 'do'`,
    [retry.id],
  );
  assert.equal(failed.attempts, 1);
  assert.equal(failed.finished_at, null);
  assert.ok(failed.last_error);
  assert.equal((await db.query("SELECT id FROM alert_linkage_jobs WHERE alert_id = ?", [retry.id])).length, 0);
  await db.query("UPDATE alert_action_jobs SET due_at = clock_timestamp() WHERE id = ?", [failed.id]);
  await processPendingAlertActions();
  const [completed] = await db.query("SELECT * FROM alert_action_jobs WHERE id = ?", [failed.id]);
  assert.equal(completed.attempts, 2);
  assert.ok(completed.finished_at);
  await makeDue(retry.id);
}

async function checkEmailBatch(ruleId) {
  await db.query(
    `INSERT INTO alert_email_subscriptions (rule_id, enabled, repeat_max_send_count, to_emails)
     VALUES (?, TRUE, 1, ARRAY['alerts@example.invalid'])`,
    [ruleId],
  );
  const rows = await db.query(
    `INSERT INTO alerts (source, source_id, alert_type, dimension_key, severity, message, rule_id)
     SELECT 'device', ?, 'offline', ? || n, 'warning', n::text, ?
     FROM generate_series(1,51) n RETURNING id`,
    [SOURCE_ID, key("email-"), ruleId],
  );
  await db.query(
    `INSERT INTO alert_email_send_state (alert_id, rule_id, send_count, last_sent_at)
     SELECT unnest(?::integer[]), ?, 1, LOCALTIMESTAMP`,
    [rows.slice(0, 50).map((a) => a.id), ruleId],
  );
  assert.equal((await processActiveAlertEmailResends()).processed, 1);
  assert.equal(emails.length, 1);
  assert.match(emails[0].text, /訊息：\n51/);
  assert.equal((await processActiveAlertEmailResends()).processed, 0);

  const incident = await alertService.createAlert({
    source: "device", source_id: SOURCE_ID, alert_type: "offline",
    dimension_key: key("email-only"), severity: "warning", message: "email-only", rule_id: ruleId,
  });
  await processPendingAlertActions();
  const jobs = await db.query(
    `SELECT j.action FROM alert_action_jobs j
     JOIN alert_events e ON e.id = j.alert_event_id WHERE e.alert_id = ?`,
    [incident.id],
  );
  assert.deepEqual(jobs.map((job) => job.action), ["email"]);
}

async function checkEnvironmentThresholds() {
  const source = "environment";
  const target = { systemId: SOURCE_ID + 1, locationId: 501, zoneId: 601 };
  const makeRule = (parameter, zoneId) => alertRules.createAlertRule({
    source, alert_type: "threshold", severity: "warning",
    target_type: "zone", target_id: zoneId, condition_type: "threshold",
    condition_config: { parameter, operator: ">", value: 30 },
  });
  const temperature = await makeRule("temperature", target.zoneId);
  await makeRule("humidity", target.zoneId);
  await makeRule("pm25", target.zoneId + 1);
  const readings = { temperature: 35, humidity: 50, pm25: 99 };
  const activeKeys = async () => {
    const rows = await alertService.findAllActiveAlerts(source, target.systemId, "threshold");
    return rows.map((row) => row.dimension_key).sort();
  };

  await checkAndResolveThresholds(target.systemId, readings, target);
  assert.deepEqual(await activeKeys(), ["threshold:humidity", "threshold:temperature"]);

  alertRules.clearThresholdRulesCache(source);
  const query = db.query;
  db.query = (sql, params) => {
    if (sql.includes("SELECT * FROM active_alert_rules")) {
      throw new Error("simulated rule read failure");
    }
    return query(sql, params);
  };
  try {
    await checkAndResolveThresholds(target.systemId, { temperature: 10, humidity: 10 }, target);
  } finally {
    db.query = query;
  }
  assert.deepEqual(await activeKeys(), ["threshold:humidity", "threshold:temperature"]);

  await alertRules.updateAlertRule(temperature.id, { enabled: false });
  await checkAndResolveThresholds(target.systemId, {}, target);
  assert.deepEqual(await activeKeys(), ["threshold:humidity"]);
  await checkAndResolveThresholds(target.systemId, { humidity: 15 }, target);
  assert.deepEqual(await activeKeys(), []);
}

async function checkUnignoreTrackingScope() {
  const sourceId = SOURCE_ID + 2;
  const create = (dimension_key) => alertService.createAlert({
    source: "device", source_id: sourceId, alert_type: "offline",
    dimension_key, severity: "warning", message: "tracking scope",
  });
  const recovered = await create("offline:default");
  const unrelated = await create(key("offline-other"));
  const [actor] = await db.query(
    "INSERT INTO users (username, password_hash) VALUES (?, ?) RETURNING id",
    [key("actor"), "disposable-test"],
  );
  await alertService.ignoreAlerts(sourceId, "offline", actor.id, "device", recovered.dimension_key);
  await db.query(
    `INSERT INTO error_tracking (source, source_id, alert_type, error_count, alert_created)
     VALUES ('device', ?, 'offline', 0, TRUE), ('device', ?, 'error', 2, FALSE)`,
    [sourceId, sourceId],
  );
  await alertService.unignoreAlerts(sourceId, "offline", actor.id, "device", recovered.dimension_key);
  const [audit] = await db.query(
    "SELECT actor_user_id FROM alert_events WHERE alert_id = ? AND event_type = 'unignored'",
    [recovered.id],
  );
  assert.equal(audit.actor_user_id, actor.id);
  assert.equal((await alertService.getAlertById(recovered.id)).status, "resolved");
  assert.equal((await alertService.getAlertById(unrelated.id)).status, "active");
  const tracking = await db.query(
    "SELECT alert_created FROM error_tracking WHERE source = 'device' AND source_id = ? ORDER BY alert_type",
    [sourceId],
  );
  assert.deepEqual(tracking.map((row) => row.alert_created), [false, false]);
}

async function run() {
  const [warning, critical, email] = await db.query("SELECT id FROM alert_rules ORDER BY id LIMIT 3");
  await checkCursorAndRollover();
  await checkSeverityAndLinkage(warning.id, critical.id);
  await checkEmailBatch(email.id);
  await checkEnvironmentThresholds();
  await checkUnignoreTrackingScope();
  await delay(600); // The alert-count broadcast uses a 500 ms debounce.
  console.log("Alert integration verification passed");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => db.close());
