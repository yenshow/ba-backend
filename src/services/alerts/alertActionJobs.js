const db = require("../../database/db");
const { runOutsideAuditContext } = require("../../utils/auditContext");
const logger = require("../../utils/logger").createLogger("alertActionJobs");
const doLinkage = require("./alertLinkageService");
const door = require("./alertAccessDoorLinkageService");
const sip = require("./alertSipRingLinkageService");
const elevator = require("./alertElevatorCallLinkageService");
const email = require("./alertEmailNotifier");

const triggerActions = {
  do: doLinkage.processLinkagesForNewAlert,
  access_door: door.processAccessDoorLinkagesForNewAlert,
  sip_ring: sip.processSipRingLinkagesForNewAlert,
  elevator_call: elevator.processElevatorCallLinkagesForNewAlert,
  email: (alert) => email.notifyNewAlertByEmail(alert, { throwOnFailure: true }),
};

async function enqueueTriggerActions(query, eventId, ruleId) {
  if (ruleId == null) return false;
  const { rowCount } = await query(
    `WITH target AS (SELECT ?::bigint AS event_id, ?::integer AS rule_id),
     configured AS (
       SELECT 'do' AS action FROM active_alert_linkages l JOIN target t USING (rule_id)
       WHERE l.enabled AND l.do_device_id IS NOT NULL AND l.do_address IS NOT NULL
       UNION
       SELECT 'access_door' FROM alert_access_door_linkages l JOIN target t USING (rule_id)
       WHERE l.enabled
       UNION
       SELECT 'sip_ring' FROM alert_sip_ring_linkages l JOIN target t USING (rule_id)
       WHERE l.enabled
       UNION
       SELECT 'elevator_call' FROM alert_elevator_call_linkages l JOIN target t USING (rule_id)
       WHERE l.enabled
       UNION
       SELECT 'email' FROM alert_email_subscriptions s JOIN target t USING (rule_id)
       WHERE s.enabled AND cardinality(s.to_emails) > 0
     )
     INSERT INTO alert_action_jobs (alert_event_id, rule_id, action)
     SELECT event_id, rule_id, action FROM target CROSS JOIN configured`,
    [eventId, ruleId],
  );
  return rowCount > 0;
}

async function runAction(query, job) {
  const [alert] = await query(
    `SELECT a.* FROM alerts a JOIN alert_events e ON e.alert_id = a.id
     WHERE e.id = ?`,
    [job.alert_event_id],
  );
  if (job.action === "resolve_do" || job.action === "rollover_do") {
    if (alert.status !== "resolved") return;
    await doLinkage.revertLinkagesForClosedAlert(
      alert.id, job.action === "resolve_do" ? "resolve" : "rollover",
    );
    return;
  }
  if (alert.status === "active" && alert.rule_id === job.rule_id) {
    await triggerActions[job.action](alert);
  }
}

async function processNextAction() {
  return db.transaction(async (query) => {
    const [job] = await query(
      `SELECT * FROM alert_action_jobs
       WHERE finished_at IS NULL AND due_at <= CURRENT_TIMESTAMP
       ORDER BY due_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );
    if (!job) return false;

    try {
      await runAction(query, job);
      await query(
        `UPDATE alert_action_jobs
         SET finished_at = clock_timestamp(), attempts = attempts + 1, last_error = NULL
         WHERE id = ?`,
        [job.id],
      );
    } catch (error) {
      const delay = Math.min(300, 5 * 2 ** Math.min(job.attempts, 6));
      const message = String(error?.message || error).slice(0, 1000);
      await query(
        `UPDATE alert_action_jobs
         SET due_at = clock_timestamp() + make_interval(secs => ?),
             attempts = attempts + 1, last_error = ?
         WHERE id = ?`,
        [delay, message, job.id],
      );
      logger.warn("警報工作執行失敗，稍後重試", { jobId: job.id, action: job.action, error: message });
    }
    return true;
  });
}

let processing = null;

function processPendingAlertActions() {
  if (processing) return processing;
  processing = (async () => {
    for (let processed = 0; processed < 50; processed += 1) {
      if (!await processNextAction()) break;
    }
  })().finally(() => { processing = null; });
  return processing;
}

function wakeAlertActions() {
  runOutsideAuditContext(() => {
    void processPendingAlertActions().catch((error) => {
      logger.warn("警報工作佇列處理失敗", { error: error?.message || String(error) });
    });
  });
}

module.exports = { enqueueTriggerActions, processPendingAlertActions, wakeAlertActions };
