/**
 * 保全時間排程／佈防閘門（DI／門禁共用）
 * - DI：bit_state 規則＋佈防閘門；bit false → 結案，並清同點位門禁殘留
 * - 門禁／讀卡：排程外建 `access:device:*`；逾時自動結案（access_alert_resolve_sec）
 * - 撤防／許可時段：不建活動類 alert，並結案殘留
 */
const db = require("../../database/db");
const alertService = require("../alerts/alertService");
const securityScheduleService = require("./securityScheduleService");
const securityArmingDelayService = require("./securityArmingDelayService");
const { createLogger } = require("../../utils/logger");

const logger = createLogger("securityAlertGate");

const ALCOHOL_SUB_TYPES = new Set([2077, 2078, 2079]);
const CONNECTIVITY_ALERT_TYPES = new Set(["offline", "error"]);
const ACCESS_DEVICE_DIMENSION_PREFIX = "access:device:";

/** @type {Map<string, NodeJS.Timeout>} key → timer */
const accessAutoResolveTimers = new Map();
/** DI 復歸路徑：每 process 每 system 至少做一次門禁殘留 catch-up（重啟後無 timer） */
const accessDiCatchUpDone = new Set();

function isAccessDeviceDimensionKey(dimensionKey) {
  return String(dimensionKey || "").startsWith(ACCESS_DEVICE_DIMENSION_PREFIX);
}

function accessResolveKey(systemId, alertType, dimensionKey) {
  return `${Number(systemId)}:${String(alertType || "")}:${dimensionKey == null ? "" : String(dimensionKey)}`;
}

function hasAccessAutoResolveForSystem(systemId) {
  const prefix = `${Number(systemId)}:`;
  for (const key of accessAutoResolveTimers.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function cancelAccessAlertAutoResolve(systemId, alertType, dimensionKey) {
  const key = accessResolveKey(systemId, alertType, dimensionKey);
  const timer = accessAutoResolveTimers.get(key);
  if (!timer) return;
  clearTimeout(timer);
  accessAutoResolveTimers.delete(key);
}

function cancelAllAccessAlertAutoResolvesForSystem(systemId) {
  const prefix = `${Number(systemId)}:`;
  for (const [key, timer] of accessAutoResolveTimers.entries()) {
    if (!key.startsWith(prefix)) continue;
    clearTimeout(timer);
    accessAutoResolveTimers.delete(key);
  }
}

function scheduleAccessAlertAutoResolve({
  systemId,
  alertType,
  dimensionKey,
  resolveSec,
}) {
  const sid = Number(systemId);
  if (!Number.isFinite(sid) || sid <= 0) return;
  if (!isAccessDeviceDimensionKey(dimensionKey)) return;

  const sec = Math.max(
    securityScheduleService.MIN_ACCESS_ALERT_RESOLVE_SEC,
    Math.min(
      securityScheduleService.MAX_ACCESS_ALERT_RESOLVE_SEC,
      Math.floor(
        Number(resolveSec) ||
          securityScheduleService.DEFAULT_ACCESS_ALERT_RESOLVE_SEC,
      ),
    ),
  );

  cancelAccessAlertAutoResolve(sid, alertType, dimensionKey);
  const key = accessResolveKey(sid, alertType, dimensionKey);
  const timer = setTimeout(() => {
    accessAutoResolveTimers.delete(key);
    Promise.resolve()
      .then(() =>
        alertService.resolveAlert(
          sid,
          alertType,
          alertService.ALERT_SOURCES.SECURITY,
          dimensionKey ?? null,
        ),
      )
      .catch((err) => {
        if (!String(err?.message || "").includes("未找到可更新的警報")) {
          logger.warn("門禁警報逾時結案失敗", {
            error: err?.message || String(err),
            systemId: sid,
            alertType,
            dimensionKey,
          });
        }
      });
  }, sec * 1000);
  if (typeof timer.unref === "function") timer.unref();
  accessAutoResolveTimers.set(key, timer);
}

async function evaluateDisarmedState(systemId, at = new Date()) {
  const arming =
    await securityScheduleService.getArmingConfigBySystemId(systemId);

  if (!arming) {
    return {
      disarmed: true,
      arming: null,
      schedulePermitted: true,
      inExitGrace: false,
    };
  }

  if (arming.armingMode === "twenty_four_hour") {
    return {
      disarmed: false,
      arming,
      schedulePermitted: false,
      inExitGrace: false,
    };
  }

  const schedulePermitted = await securityScheduleService.isPermittedNow(
    arming.locationId,
    at,
  );
  securityArmingDelayService.syncExitGrace(
    arming.locationId,
    schedulePermitted,
    arming,
  );
  const inExitGrace =
    !schedulePermitted &&
    arming.armingMode === "delay" &&
    securityArmingDelayService.isInExitGrace(arming.locationId);

  return {
    disarmed: schedulePermitted || inExitGrace,
    arming,
    schedulePermitted,
    inExitGrace,
  };
}

async function createAlertNow({
  systemId,
  alertType,
  dimensionKey,
  message,
  severity,
  ruleId,
  accessAlertResolveSec,
}) {
  const created = await alertService.createAlert({
    source: alertService.ALERT_SOURCES.SECURITY,
    source_id: Number(systemId),
    alert_type: alertType,
    dimension_key: dimensionKey,
    severity,
    message,
    rule_id: ruleId != null ? Number(ruleId) : null,
  });
  if (isAccessDeviceDimensionKey(dimensionKey)) {
    scheduleAccessAlertAutoResolve({
      systemId,
      alertType,
      dimensionKey,
      resolveSec:
        accessAlertResolveSec ??
        securityScheduleService.DEFAULT_ACCESS_ALERT_RESOLVE_SEC,
    });
  }
  return created;
}

async function createOutsideScheduleAlert({
  systemId,
  alertType,
  dimensionKey,
  message,
  severity = alertService.SEVERITIES.WARNING,
  ruleId = null,
  at = null,
}) {
  const sid = Number(systemId);
  if (!Number.isFinite(sid) || sid <= 0) return null;

  const when = at ? new Date(at) : new Date();
  const { disarmed, arming } = await evaluateDisarmedState(sid, when);
  if (disarmed) {
    securityArmingDelayService.cancelEntryDelay(sid, alertType, dimensionKey);
    await resolveSecurityActivityAlerts(sid);
    return null;
  }

  const accessAlertResolveSec = arming?.accessAlertResolveSec;
  const payload = {
    systemId: sid,
    alertType,
    dimensionKey,
    message,
    severity,
    ruleId,
    accessAlertResolveSec,
  };

  if (arming?.armingMode === "delay") {
    const result = securityArmingDelayService.startOrContinueEntryDelay({
      systemId: sid,
      alertType,
      dimensionKey,
      entryDelaySec: arming.entryDelaySec,
      onFire: () => createAlertNow(payload),
    });
    if (result === "pending") return null;
  }

  return createAlertNow(payload);
}

/**
 * @param {number} systemId
 * @param {{ dimensionPrefix?: string|null }} [opts]
 */
async function resolveSecurityAlerts(systemId, opts = {}) {
  const sid = Number(systemId);
  if (!Number.isFinite(sid) || sid <= 0) return 0;

  const dimensionPrefix =
    opts.dimensionPrefix == null ? null : String(opts.dimensionPrefix);
  const accessOnly =
    dimensionPrefix != null &&
    dimensionPrefix.startsWith(ACCESS_DEVICE_DIMENSION_PREFIX);

  if (!accessOnly) {
    securityArmingDelayService.cancelAllEntryDelaysForSystem(sid);
    cancelAllAccessAlertAutoResolvesForSystem(sid);
  } else {
    cancelAllAccessAlertAutoResolvesForSystem(sid);
  }

  const params = [alertService.ALERT_SOURCES.SECURITY, sid];
  let sql = `SELECT alert_type, dimension_key
       FROM alerts
       WHERE source = ?
         AND source_id = ?
         AND status = 'active'
         AND alert_type IS NOT NULL`;
  if (dimensionPrefix) {
    sql += ` AND dimension_key LIKE ?`;
    params.push(`${dimensionPrefix}%`);
  }

  let rows = [];
  try {
    rows = await db.query(sql, params);
  } catch (err) {
    logger.warn("查詢保全警報失敗", {
      error: err?.message || String(err),
      systemId: sid,
      dimensionPrefix,
    });
    return 0;
  }

  let resolved = 0;
  for (const row of rows || []) {
    const alertType = String(row.alert_type || "").trim();
    if (!alertType || CONNECTIVITY_ALERT_TYPES.has(alertType)) continue;
    try {
      await alertService.resolveAlert(
        sid,
        alertType,
        alertService.ALERT_SOURCES.SECURITY,
        row.dimension_key ?? null,
      );
      resolved += 1;
    } catch (err) {
      if (!String(err?.message || "").includes("未找到可更新的警報")) {
        logger.warn("結案保全警報失敗", {
          error: err?.message || String(err),
          systemId: sid,
          alertType,
        });
      }
    }
  }
  return resolved;
}

async function resolveAccessDeviceAlertsForSystem(systemId) {
  return resolveSecurityAlerts(systemId, {
    dimensionPrefix: ACCESS_DEVICE_DIMENSION_PREFIX,
  });
}

async function resolveSecurityActivityAlerts(systemId) {
  return resolveSecurityAlerts(systemId);
}

/** DI 恢復：結案該 DI 維度；同點位門禁殘留視需要一併清 */
async function cancelPendingSecurityAlert({
  systemId,
  alertType,
  dimensionKey,
}) {
  const sid = Number(systemId);
  if (!Number.isFinite(sid) || sid <= 0) return;
  securityArmingDelayService.cancelEntryDelay(sid, alertType, dimensionKey);
  cancelAccessAlertAutoResolve(sid, alertType, dimensionKey);
  try {
    await alertService.resolveAlert(
      sid,
      alertType,
      alertService.ALERT_SOURCES.SECURITY,
      dimensionKey ?? null,
    );
  } catch (err) {
    if (!String(err?.message || "").includes("未找到可更新的警報")) {
      logger.warn("結案保全警報失敗", {
        error: err?.message || String(err),
        systemId: sid,
        alertType,
      });
    }
  }

  if (isAccessDeviceDimensionKey(dimensionKey)) return;

  // 有 timer，或重啟後尚未 catch-up：才查／清門禁殘留（避免每輪 DI false 空查）
  const shouldClearAccess =
    hasAccessAutoResolveForSystem(sid) || !accessDiCatchUpDone.has(sid);
  accessDiCatchUpDone.add(sid);
  if (shouldClearAccess) {
    await resolveAccessDeviceAlertsForSystem(sid);
  }
}

async function resolveActivityAlertsIfPermitted(systemId, permitted = null) {
  const sid = Number(systemId);
  if (!Number.isFinite(sid) || sid <= 0) return 0;

  let disarmed;
  if (permitted == null) {
    const state = await evaluateDisarmedState(sid);
    disarmed = state.disarmed;
  } else {
    disarmed = Boolean(permitted);
  }
  if (!disarmed) return 0;
  return resolveSecurityActivityAlerts(sid);
}

async function maybeAlertAccessEvent({ deviceId, eventTime, payload }) {
  const did = Number(deviceId);
  if (!Number.isFinite(did) || did <= 0) return;
  const sub = Number(payload?.subEventType ?? payload?.minor);
  if (ALCOHOL_SUB_TYPES.has(sub)) return;

  const locations =
    await securityScheduleService.listSecurityLocationsByAccessDeviceId(did);
  if (!locations.length) return;

  const at = eventTime ? new Date(eventTime) : new Date();
  for (const loc of locations) {
    try {
      await createOutsideScheduleAlert({
        systemId: loc.systemId,
        alertType: "di",
        dimensionKey: `access:device:${did}`,
        message: `保全時間排程外活動：${loc.locationName || "地點"}（門禁／讀卡設備 #${did}）`,
        severity: alertService.SEVERITIES.WARNING,
        at,
      });
    } catch (err) {
      logger.warn("保全門禁時段告警失敗", {
        error: err?.message || String(err),
        deviceId: did,
        systemId: loc.systemId,
      });
    }
  }
}

module.exports = {
  createOutsideScheduleAlert,
  cancelPendingSecurityAlert,
  resolveSecurityActivityAlerts,
  resolveActivityAlertsIfPermitted,
  maybeAlertAccessEvent,
  evaluateDisarmedState,
};
