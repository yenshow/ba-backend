const db = require("../../database/db");
const modbusBatchService = require("../devices/modbusBatchService");
const { resolveModbusDeviceConfig } = require("../devices/modbusDeviceConfig");
const logger = require("../../utils/logger");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const {
  recordControlWriteEvent,
} = require("../operationalEvents/operationalEventHooks");

const linkageLogger = logger.createLogger("alertLinkageService");

/** 記憶體計時器：僅叫醒到期工作；真相在 alert_linkage_jobs */
const jobWakeTimers = new Map(); // jobId -> Timeout
/** 同一 DO 序列化寫入 */
const doWriteChains = new Map(); // doKey -> Promise

const buildDoKey = (doDeviceId, doAddress) =>
  `${Number(doDeviceId)}:${Number(doAddress)}`;

const REVERT_EXECUTION_TYPES = ["auto_off", "manual_revert", "rollover_revert"];

function backoffSeconds(attempts) {
  const n = Math.max(0, Number(attempts) || 0);
  return Math.min(300, 5 * 2 ** Math.min(n, 6));
}

function enqueueDoOp(doDeviceId, doAddress, fn) {
  const key = buildDoKey(doDeviceId, doAddress);
  const prev = doWriteChains.get(key) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (doWriteChains.get(key) === next) doWriteChains.delete(key);
  });
  doWriteChains.set(key, next);
  return next;
}

async function insertExecution({
  linkageId,
  alertId = null,
  executionType,
  doDeviceId = null,
  doAddress = null,
  doValue = null,
  success,
  errorMessage = null,
  createdBy = null,
}) {
  const rows = await db.query(
    `
      INSERT INTO alert_linkage_executions (
        linkage_id,
        alert_id,
        execution_type,
        do_device_id,
        do_address,
        do_value,
        success,
        error_message,
        created_by,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      RETURNING id
    `,
    [
      Number(linkageId),
      alertId != null ? Number(alertId) : null,
      String(executionType),
      doDeviceId != null ? Number(doDeviceId) : null,
      doAddress != null ? Number(doAddress) : null,
      typeof doValue === "boolean" ? doValue : null,
      Boolean(success),
      errorMessage ? String(errorMessage) : null,
      createdBy != null ? Number(createdBy) : null,
    ],
  );
  return rows?.[0]?.id ?? null;
}

const normalizeDoOutputValue = (v) => {
  const s = String(v ?? "")
    .trim()
    .toLowerCase();
  return s === "off" ? "off" : "on";
};

const outputValueToBool = (v) => normalizeDoOutputValue(v) === "on";

async function writeDo({
  linkageId,
  alertId = null,
  executionType,
  doDeviceId,
  doAddress,
  doValue,
  createdBy = null,
}) {
  let cfg;
  let error = null;
  try {
    cfg = await resolveModbusDeviceConfig(doDeviceId);
    if (!cfg) {
      error = `DO 設備連線設定不足 (device_id=${doDeviceId})`;
    } else if (!await modbusBatchService.writeCoilValues(Number(doAddress), Boolean(doValue), cfg)) {
      error = "writeCoil 回傳失敗";
    }
  } catch (err) {
    error = err?.message || String(err);
  }

  const executionId = await insertExecution({
    linkageId,
    alertId,
    executionType,
    doDeviceId,
    doAddress,
    doValue,
    success: error === null,
    errorMessage: error,
    createdBy,
  });
  if (error !== null) return { success: false, error };

  void recordControlWriteEvent({
    deviceConfig: cfg,
    source: "alert_linkage",
    deviceId: doDeviceId,
    address: doAddress,
    value: Boolean(doValue),
    actorUserId: createdBy,
    refTable: "alert_linkage_executions",
    refId: executionId,
    payloadExtra: {
      fromAlertLinkage: true,
      linkageId,
      executionType,
      doDeviceId,
      doAddress,
      doValue: Boolean(doValue),
    },
  });
  return { success: true, executionId };
}

function clearJobWakeTimer(jobId) {
  const id = Number(jobId);
  if (!Number.isFinite(id)) return;
  const existing = jobWakeTimers.get(id);
  if (existing) {
    clearTimeout(existing);
    jobWakeTimers.delete(id);
  }
}

function armJobWakeTimer(job) {
  const jobId = Number(job?.id);
  if (!Number.isFinite(jobId)) return;
  clearJobWakeTimer(jobId);
  const dueAt = new Date(job.due_at).getTime();
  const delay = Number.isFinite(dueAt)
    ? Math.max(0, dueAt - Date.now())
    : 0;
  const timeout = setTimeout(() => {
    jobWakeTimers.delete(jobId);
    void processDueJobsForDo(job.do_device_id, job.do_address).catch((err) => {
      linkageLogger.warn("到期連動復歸工作執行失敗", {
        jobId,
        error: err?.message || String(err),
      });
      armJobWakeTimer({ ...job, due_at: new Date(Date.now() + 5000) });
    });
  }, delay);
  timeout.unref();
  jobWakeTimers.set(jobId, timeout);
}

/**
 * 尚未被成功復歸抵銷、且警報仍為 active／ignored 的成功 trigger
 */
async function listActiveDoDemands(doDeviceId, doAddress, excludeTriggerId) {
  const rows = await db.query(
    `
    SELECT e.id, e.alert_id, e.linkage_id, e.do_device_id, e.do_address, e.do_value, e.created_at
    FROM alert_linkage_executions e
    INNER JOIN alerts a ON a.id = e.alert_id
    WHERE e.execution_type = 'trigger'
      AND e.success = TRUE
      AND e.do_value IS NOT NULL
      AND e.do_device_id = ?
      AND e.do_address = ?
      AND a.status IN ('active', 'ignored')
      AND e.id <> ?
      AND NOT EXISTS (
        SELECT 1 FROM alert_linkage_jobs j
        WHERE j.trigger_execution_id = e.id AND j.status IN ('succeeded', 'superseded')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM alert_linkage_executions r
        WHERE r.alert_id = e.alert_id
          AND r.do_device_id = e.do_device_id
          AND r.do_address = e.do_address
          AND r.linkage_id = e.linkage_id
          AND r.success = TRUE
          AND r.execution_type = ANY(?::text[])
          AND (r.created_at, r.id) > (e.created_at, e.id)
      )
    ORDER BY e.created_at ASC, e.id ASC
    `,
    [Number(doDeviceId), Number(doAddress), excludeTriggerId, REVERT_EXECUTION_TYPES],
  );
  return rows || [];
}

async function listUnoffsetSuccessfulTriggersForAlert(alertId) {
  const aid = Number(alertId);
  if (!Number.isFinite(aid)) return [];
  const rows = await db.query(
    `
    SELECT e.id, e.alert_id, e.linkage_id, e.do_device_id, e.do_address, e.do_value, e.created_at
    FROM alert_linkage_executions e
    WHERE e.execution_type = 'trigger'
      AND e.success = TRUE
      AND e.do_value IS NOT NULL
      AND e.alert_id = ?
      AND e.do_device_id IS NOT NULL
      AND e.do_address IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM alert_linkage_jobs j
        WHERE j.trigger_execution_id = e.id AND j.status IN ('succeeded', 'superseded')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM alert_linkage_executions r
        WHERE r.alert_id = e.alert_id
          AND r.do_device_id = e.do_device_id
          AND r.do_address = e.do_address
          AND r.linkage_id = e.linkage_id
          AND r.success = TRUE
          AND r.execution_type = ANY(?::text[])
          AND (r.created_at, r.id) > (e.created_at, e.id)
      )
    ORDER BY e.created_at ASC, e.id ASC
    `,
    [aid, REVERT_EXECUTION_TYPES],
  );
  return rows || [];
}

async function upsertLinkageJob({
  triggerExecutionId,
  alertId,
  linkageId,
  doDeviceId,
  doAddress,
  assertedValue,
  revertValue,
  dueAt,
  reason,
}) {
  const [job] = await db.query(
    `INSERT INTO alert_linkage_jobs (
        trigger_execution_id, alert_id, linkage_id, do_device_id, do_address,
        asserted_value, revert_value, due_at, reason
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (trigger_execution_id) WHERE status IN ('pending', 'failed')
      DO UPDATE SET due_at = EXCLUDED.due_at, reason = EXCLUDED.reason,
                    status = 'pending', last_error = NULL, updated_at = CURRENT_TIMESTAMP
      RETURNING *`,
    [
      triggerExecutionId, alertId, linkageId, doDeviceId, doAddress,
      assertedValue, revertValue, dueAt, reason,
    ],
  );
  armJobWakeTimer(job);
  return job;
}

async function finishRevertJob(jobId, status) {
  clearJobWakeTimer(jobId);
  await db.query(
    `UPDATE alert_linkage_jobs
     SET status = ?, last_error = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [status, jobId],
  );
}

async function markJobFailed(jobId, errorMessage, attempts) {
  const nextAttempts = (Number(attempts) || 0) + 1;
  const dueAt = new Date(Date.now() + backoffSeconds(nextAttempts) * 1000);
  const rows = await db.query(
    `UPDATE alert_linkage_jobs
     SET status = 'failed',
         attempts = ?,
         last_error = ?,
         due_at = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?
     RETURNING *`,
    [nextAttempts, errorMessage ? String(errorMessage) : null, dueAt.toISOString(), Number(jobId)],
  );
  const job = rows?.[0] || null;
  if (job) armJobWakeTimer(job);
  return job;
}

/**
 * 執行單一 DO 上到期的復歸工作（序列化）
 */
async function processDueJobsForDo(doDeviceId, doAddress) {
  if (doDeviceId == null || doAddress == null) return { reverted: 0 };
  return enqueueDoOp(doDeviceId, doAddress, async () => {
    const jobs = await db.query(
      `
      SELECT *
      FROM alert_linkage_jobs
      WHERE status IN ('pending', 'failed')
        AND do_device_id = ?
        AND do_address = ?
        AND due_at <= CURRENT_TIMESTAMP
      ORDER BY due_at ASC, id ASC
      `,
      [Number(doDeviceId), Number(doAddress)],
    );
    let reverted = 0;
    for (const job of jobs || []) {
      if (await executeRevertJob(job)) reverted += 1;
    }
    return { reverted };
  });
}

const REVERT_EXECUTION_BY_REASON = {
  auto_off: "auto_off",
  resolve: "manual_revert",
  rollover: "rollover_revert",
};

async function executeRevertJob(job) {
  const { do_device_id: doDeviceId, do_address: doAddress } = job;
  const demands = await listActiveDoDemands(doDeviceId, doAddress, job.trigger_execution_id);
  const remaining = demands.at(-1);
  if (remaining && remaining.do_value === job.asserted_value) {
    await finishRevertJob(job.id, "superseded");
    return false;
  }

  const result = await writeDo({
    linkageId: job.linkage_id,
    alertId: job.alert_id,
    executionType: REVERT_EXECUTION_BY_REASON[job.reason],
    doDeviceId,
    doAddress,
    doValue: remaining?.do_value ?? job.revert_value,
  });
  if (result.success) {
    await finishRevertJob(job.id, "succeeded");
  } else {
    await markJobFailed(job.id, result.error, job.attempts);
  }
  return result.success;
}

async function revertLinkagesForClosedAlert(alertId, reason) {
  const triggers = await listUnoffsetSuccessfulTriggersForAlert(alertId);
  const doKeys = new Set();
  const dueAt = new Date();

  for (const trigger of triggers) {
    await upsertLinkageJob({
      triggerExecutionId: trigger.id,
      alertId,
      linkageId: trigger.linkage_id,
      doDeviceId: trigger.do_device_id,
      doAddress: trigger.do_address,
      assertedValue: trigger.do_value,
      revertValue: !trigger.do_value,
      dueAt,
      reason,
    });
    doKeys.add(buildDoKey(trigger.do_device_id, trigger.do_address));
  }
  for (const key of doKeys) {
    await processDueJobsForDo(...key.split(":").map(Number));
  }
}

async function resumePendingLinkageJobs() {
  try {
    const jobs = await db.query(
      `
      SELECT *
      FROM alert_linkage_jobs
      WHERE status IN ('pending', 'failed')
      ORDER BY due_at ASC, id ASC
      `,
    );
    let dueProcessed = 0;
    const dueDoKeys = new Set();
    for (const job of jobs || []) {
      const dueMs = new Date(job.due_at).getTime();
      if (Number.isFinite(dueMs) && dueMs <= Date.now()) {
        dueDoKeys.add(buildDoKey(job.do_device_id, job.do_address));
      } else {
        armJobWakeTimer(job);
      }
    }
    for (const key of dueDoKeys) {
      const [doDeviceId, doAddress] = key.split(":").map(Number);
      const r = await processDueJobsForDo(doDeviceId, doAddress);
      dueProcessed += Number(r?.reverted || 0);
    }
    if ((jobs || []).length > 0) {
      linkageLogger.info("已恢復連動復歸工作", {
        openJobs: jobs.length,
        dueProcessed,
      });
    }
    return { openJobs: (jobs || []).length, dueProcessed };
  } catch (err) {
    linkageLogger.warn("恢復連動復歸工作失敗", {
      error: err?.message || String(err),
    });
    return { openJobs: 0, dueProcessed: 0, error: err?.message || String(err) };
  }
}

function mapLinkageRowFromJoin(row) {
  if (!row) return null;
  const linkage = {
    id: row.id,
    enabled: row.enabled,
    rule_id: row.rule_id,
    do_device_id: row.do_device_id,
    do_address: row.do_address,
    do_output_value: row.do_output_value,
    auto_off_seconds: row.auto_off_seconds,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (row.r_id != null) {
    linkage.rule = {
      id: row.r_id,
      source: row.r_source,
      alert_type: row.r_alert_type,
      severity: row.r_severity,
      dimension_key: row.r_dimension_key,
      enabled: row.r_enabled,
      condition_type: row.r_condition_type,
      condition_config: row.r_condition_config,
      target_type: row.r_target_type,
      target_id: row.r_target_id,
    };
  } else {
    linkage.rule = null;
  }
  return linkage;
}

async function assertRuleExists(ruleId) {
  const id = Number(ruleId);
  if (!Number.isInteger(id) || id <= 0) {
    throwApiError(C.ALERT_LINKAGE_RULE_ID_INVALID, "rule_id 不合法");
  }
  const rows = await db.query(
    `SELECT id FROM active_alert_rules WHERE id = ? LIMIT 1`,
    [id],
  );
  if (!Array.isArray(rows) || rows.length === 0) {
    throwApiError(C.ALERT_RULE_NOT_FOUND, `警報規則不存在: rule_id=${id}`);
  }
}

async function listLinkages() {
  const rows = await db.query(
    `
      SELECT
        l.id,
        l.enabled,
        l.rule_id,
        l.do_device_id,
        l.do_address,
        l.do_output_value,
        l.auto_off_seconds,
        l.created_by,
        l.created_at,
        l.updated_at,
        r.id AS r_id,
        r.source AS r_source,
        r.alert_type AS r_alert_type,
        r.severity AS r_severity,
        r.dimension_key AS r_dimension_key,
        r.enabled AS r_enabled,
        r.condition_type AS r_condition_type,
        r.condition_config AS r_condition_config,
        r.target_type AS r_target_type,
        r.target_id AS r_target_id
      FROM active_alert_linkages l
      LEFT JOIN active_alert_rules r ON r.id = l.rule_id
      ORDER BY l.id DESC
    `,
  );
  return (rows || []).map(mapLinkageRowFromJoin);
}

async function createLinkage(payload, userId = null) {
  const {
    enabled = true,
    rule_id,
    do_device_id,
    do_address,
    do_output_value = "on",
    auto_off_seconds = null,
  } = payload || {};

  await assertRuleExists(rule_id);

  const rows = await db.query(
    `
      INSERT INTO alert_linkages (
        enabled,
        rule_id,
        do_device_id,
        do_address,
        do_output_value,
        auto_off_seconds,
        created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
      RETURNING *
    `,
    [
      Boolean(enabled),
      Number(rule_id),
      do_device_id != null ? Number(do_device_id) : null,
      do_address != null ? Number(do_address) : null,
      normalizeDoOutputValue(do_output_value),
      auto_off_seconds != null ? Number(auto_off_seconds) : null,
      userId != null ? Number(userId) : null,
    ],
  );

  const created = rows?.[0];
  if (!created) return null;

  const listed = await db.query(
    `
      SELECT
        l.id,
        l.enabled,
        l.rule_id,
        l.do_device_id,
        l.do_address,
        l.do_output_value,
        l.auto_off_seconds,
        l.created_by,
        l.created_at,
        l.updated_at,
        r.id AS r_id,
        r.source AS r_source,
        r.alert_type AS r_alert_type,
        r.severity AS r_severity,
        r.dimension_key AS r_dimension_key,
        r.enabled AS r_enabled,
        r.condition_type AS r_condition_type,
        r.condition_config AS r_condition_config,
        r.target_type AS r_target_type,
        r.target_id AS r_target_id
      FROM active_alert_linkages l
      LEFT JOIN active_alert_rules r ON r.id = l.rule_id
      WHERE l.id = ?
    `,
    [created.id],
  );
  return mapLinkageRowFromJoin(listed?.[0]) || created;
}

async function updateLinkage(id, updates, _userId = null) {
  const linkageId = Number(id);
  if (!Number.isInteger(linkageId) || linkageId <= 0) {
    throwApiError(C.ALERT_LINKAGE_ID_INVALID, "linkage id 不合法");
  }

  if (updates?.rule_id !== undefined) {
    await assertRuleExists(updates.rule_id);
  }

  const allowed = [
    "enabled",
    "rule_id",
    "do_device_id",
    "do_address",
    "do_output_value",
    "auto_off_seconds",
  ];

  const setParts = [];
  const params = [];
  for (const key of allowed) {
    if (updates?.[key] === undefined) continue;
    setParts.push(`${key} = ?`);
    if (key === "enabled") params.push(Boolean(updates[key]));
    else if (key === "do_output_value")
      params.push(normalizeDoOutputValue(updates[key]));
    else if (key === "rule_id")
      params.push(updates[key] != null ? Number(updates[key]) : null);
    else if (key === "do_device_id")
      params.push(updates[key] != null ? Number(updates[key]) : null);
    else if (key === "do_address")
      params.push(updates[key] != null ? Number(updates[key]) : null);
    else if (key === "auto_off_seconds")
      params.push(updates[key] != null ? Number(updates[key]) : null);
    else params.push(updates[key]);
  }

  if (setParts.length === 0) {
    const listed = await db.query(
      `
      SELECT
        l.id,
        l.enabled,
        l.rule_id,
        l.do_device_id,
        l.do_address,
        l.do_output_value,
        l.auto_off_seconds,
        l.created_by,
        l.created_at,
        l.updated_at,
        r.id AS r_id,
        r.source AS r_source,
        r.alert_type AS r_alert_type,
        r.severity AS r_severity,
        r.dimension_key AS r_dimension_key,
        r.enabled AS r_enabled,
        r.condition_type AS r_condition_type,
        r.condition_config AS r_condition_config,
        r.target_type AS r_target_type,
        r.target_id AS r_target_id
      FROM active_alert_linkages l
      LEFT JOIN active_alert_rules r ON r.id = l.rule_id
      WHERE l.id = ?
    `,
      [linkageId],
    );
    return mapLinkageRowFromJoin(listed?.[0]);
  }

  params.push(linkageId);
  await db.query(
    `
      UPDATE active_alert_linkages
      SET ${setParts.join(", ")}, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `,
    params,
  );

  const listed = await db.query(
    `
      SELECT
        l.id,
        l.enabled,
        l.rule_id,
        l.do_device_id,
        l.do_address,
        l.do_output_value,
        l.auto_off_seconds,
        l.created_by,
        l.created_at,
        l.updated_at,
        r.id AS r_id,
        r.source AS r_source,
        r.alert_type AS r_alert_type,
        r.severity AS r_severity,
        r.dimension_key AS r_dimension_key,
        r.enabled AS r_enabled,
        r.condition_type AS r_condition_type,
        r.condition_config AS r_condition_config,
        r.target_type AS r_target_type,
        r.target_id AS r_target_id
      FROM active_alert_linkages l
      LEFT JOIN active_alert_rules r ON r.id = l.rule_id
      WHERE l.id = ?
    `,
    [linkageId],
  );
  return mapLinkageRowFromJoin(listed?.[0]);
}

async function deleteLinkage(id) {
  const linkageId = Number(id);
  if (!Number.isInteger(linkageId) || linkageId <= 0) {
    throwApiError(C.ALERT_LINKAGE_ID_INVALID, "linkage id 不合法");
  }

  const rows = await db.query(
    `UPDATE alert_linkages SET archived_at = CURRENT_TIMESTAMP, enabled = FALSE WHERE id = ? AND archived_at IS NULL RETURNING *`,
    [linkageId],
  );
  return rows?.[0] || null;
}

async function processLinkagesForNewAlert(alert) {
  const a = alert || {};
  const rid = a.rule_id != null ? Number(a.rule_id) : null;
  if (!Number.isInteger(rid) || rid <= 0) return { processed: 0 };

  const linkages = await db.query(
    `
      SELECT *
      FROM active_alert_linkages
      WHERE enabled = true
        AND rule_id = ?
      ORDER BY id ASC
    `,
    [rid],
  );

  if (!Array.isArray(linkages) || linkages.length === 0)
    return { processed: 0 };

  let processed = 0;
  for (const linkage of linkages) {
    const doDeviceId = linkage?.do_device_id;
    const doAddress = linkage?.do_address;
    if (doDeviceId == null || doAddress == null) continue;

    const result = await enqueueDoOp(doDeviceId, doAddress, () =>
      db.transaction(async (query) => {
        // Keep the status stable until the write and its execution record are visible.
        const [active] = await query(
          `SELECT id FROM alerts WHERE id = ? AND status = 'active' AND rule_id = ?
           FOR NO KEY UPDATE`,
          [a.id, rid],
        );
        if (!active) return false;

        const [previous] = await query(
          `SELECT id, do_value, created_at AT TIME ZONE current_setting('TimeZone') AS triggered_at
           FROM alert_linkage_executions
           WHERE alert_id = ? AND linkage_id = ? AND execution_type = 'trigger' AND success
           ORDER BY id DESC LIMIT 1`,
          [a.id, linkage.id],
        );
        const asserted = previous?.do_value ?? outputValueToBool(linkage.do_output_value);
        const writeResult = previous ? { success: true, executionId: previous.id } : await writeDo({
          linkageId: linkage.id,
          alertId: a.id,
          executionType: "trigger",
          doDeviceId,
          doAddress,
          doValue: asserted,
        });
        if (!writeResult.success || !writeResult.executionId) {
          throw new Error(writeResult.error || "警報 DO 觸發失敗");
        }

        const seconds = Number(linkage.auto_off_seconds);
        if (Number.isInteger(seconds) && seconds > 0) {
          const [scheduled] = await query(
            "SELECT id FROM alert_linkage_jobs WHERE trigger_execution_id = ? LIMIT 1",
            [writeResult.executionId],
          );
          if (!scheduled) {
            const triggeredAt = previous ? previous.triggered_at.getTime() : Date.now();
            await upsertLinkageJob({
              triggerExecutionId: writeResult.executionId,
              alertId: a.id,
              linkageId: linkage.id,
              doDeviceId,
              doAddress,
              assertedValue: asserted,
              revertValue: !asserted,
              dueAt: new Date(triggeredAt + seconds * 1000),
              reason: "auto_off",
            });
          }
        }
        return !previous;
      }),
    );
    if (result) processed += 1;
  }

  return { processed };
}

async function manualTriggerLinkage(linkageId, userId = null) {
  const id = Number(linkageId);
  if (!Number.isInteger(id) || id <= 0) {
    throwApiError(C.ALERT_LINKAGE_ID_INVALID, "linkage id 不合法");
  }

  const rows = await db.query(
    `SELECT * FROM active_alert_linkages WHERE id = ? LIMIT 1`,
    [id],
  );
  const linkage = rows?.[0] || null;
  if (!linkage) throwApiError(C.ALERT_LINKAGE_NOT_FOUND, "連動規則不存在");

  const doDeviceId = linkage?.do_device_id;
  const doAddress = linkage?.do_address;
  if (doDeviceId == null || doAddress == null)
    throwApiError(C.ALERT_LINKAGE_DO_TARGET_MISSING, "此連動未設定 DO 目標");

  // 手動觸發：依此連動的「觸發時輸出」寫入一次（不建立 override）
  const result = await writeDo({
    linkageId: linkage.id,
    alertId: null,
    executionType: "manual_trigger",
    doDeviceId,
    doAddress,
    doValue: outputValueToBool(linkage?.do_output_value),
    createdBy: userId,
  });

  return { success: Boolean(result?.success) };
}

async function getSingleLinkageByRuleId(ruleId) {
  const id = Number(ruleId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const rows = await db.query(
    `
    SELECT *
    FROM active_alert_linkages
    WHERE rule_id = ?
    ORDER BY id DESC
    LIMIT 1
    `,
    [id],
  );
  return rows?.[0] || null;
}

async function getLatestLinkagesByRuleIds(ruleIds) {
  const ids = Array.isArray(ruleIds)
    ? [
        ...new Set(
          ruleIds
            .map((v) => Number(v))
            .filter((n) => Number.isInteger(n) && n > 0),
        ),
      ]
    : [];
  if (ids.length === 0) return [];

  // 每個 rule_id 只取最新一筆（以 id DESC）
  const rows = await db.query(
    `
    SELECT DISTINCT ON (rule_id) *
    FROM active_alert_linkages
    WHERE rule_id = ANY(?)
    ORDER BY rule_id ASC, id DESC
    `,
    [ids],
  );
  return rows || [];
}

async function deleteAllLinkagesForRule(ruleId) {
  const id = Number(ruleId);
  if (!Number.isInteger(id) || id <= 0) return { deleted: 0 };
  const rows = await db.query(
    `UPDATE alert_linkages SET archived_at = CURRENT_TIMESTAMP, enabled = FALSE WHERE rule_id = ? AND archived_at IS NULL RETURNING id`,
    [id],
  );
  return { deleted: rows?.length || 0 };
}

async function upsertSingleLinkageForRule(ruleId, payload, userId = null) {
  await assertRuleExists(ruleId);
  const existing = await getSingleLinkageByRuleId(ruleId);
  if (!existing) {
    return await createLinkage({ ...payload, rule_id: Number(ruleId) }, userId);
  }
  return await updateLinkage(existing.id, payload, userId);
}

module.exports = {
  listLinkages,
  createLinkage,
  updateLinkage,
  deleteLinkage,
  processLinkagesForNewAlert,
  manualTriggerLinkage,
  revertLinkagesForClosedAlert,
  resumePendingLinkageJobs,
  getSingleLinkageByRuleId,
  getLatestLinkagesByRuleIds,
  upsertSingleLinkageForRule,
  deleteAllLinkagesForRule,
};
