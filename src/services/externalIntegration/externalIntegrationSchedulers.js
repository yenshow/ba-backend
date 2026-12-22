const { DateTime } = require("luxon");
const logger = require("../../utils/logger");
const db = require("../../database/db");
const recordExportService = require("./recordExportService");
const { runExternalSyncOnce } = require("./externalSyncService");
const licenseService = require("../license/licenseService");
const {
  isExportEventTypeLicensed,
} = require("../license/backgroundScheduleMatrix");
const {
  ZONE,
  PUSH_MODE_REALTIME,
  computeNextDailyRunAt,
  computeNextExportRunAt,
  normalizeScheduleFreq,
  clampPushIntervalSeconds,
  clampExportIntervalSeconds,
  nextRealtimeRunAt,
  nextExportIntervalRunAt,
} = require("./exportSchedule");

const SCHEMA_BACKOFF_MS = 15 * 60 * 1000;
const SCHEDULE_RETRY_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function createFixedScheduler({ logger: schedLogger, loadJobs }) {
  const timers = new Map();
  let stopped = false;
  let retryTimer = null;
  let schemaErrorLogged = false;
  let revision = 0;

  const clearAll = () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const armTimer = (job, nextAt, scheduledRevision) => {
    clearTimeout(timers.get(job.key));
    const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(1000, nextAt.toMillis() - Date.now()));
    schedLogger?.info?.("已排程任務", {
      key: job.key,
      nextAt: nextAt.toISO(),
      inMs: delayMs,
    });

    const timer = setTimeout(async () => {
      if (stopped || scheduledRevision !== revision || timers.get(job.key) !== timer) return;
      timers.delete(job.key);
      // Long monthly delays exceed what one Node timer can represent.
      if (Date.now() < nextAt.toMillis()) {
        armTimer(job, nextAt, scheduledRevision);
        return;
      }
      try {
        await job.run();
      } catch (err) {
        schedLogger?.warn?.("排程任務執行失敗", {
          key: job.key,
          error: err?.message || String(err),
        });
      }
      if (stopped || scheduledRevision !== revision) return;
      try {
        armTimer(job, job.nextAfterRun(), scheduledRevision);
      } catch (err) {
        schedLogger?.warn?.("重排單一任務失敗", {
          key: job.key,
          error: err?.message || String(err),
        });
      }
    }, delayMs);

    timers.set(job.key, timer);
  };

  const scheduleAll = async () => {
    const scheduledRevision = ++revision;
    clearAll();
    if (stopped) return;

    let jobs = [];
    try {
      jobs = await loadJobs();
      if (stopped || scheduledRevision !== revision) return;
      schemaErrorLogged = false;
    } catch (err) {
      if (stopped || scheduledRevision !== revision) return;
      const schemaError = err?.code === "42703" || err?.code === "42P01";
      const backoffMs = schemaError ? SCHEMA_BACKOFF_MS : SCHEDULE_RETRY_MS;
      if (!schemaError || !schemaErrorLogged) {
        schedLogger?.warn?.("載入排程失敗，將重試", { error: err?.message || String(err), backoffMs });
      }
      schemaErrorLogged = schemaError;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!stopped && scheduledRevision === revision) void scheduleAll();
      }, backoffMs);
      return;
    }

    if (jobs.length === 0) {
      schedLogger?.info?.("無排程任務，略過");
      return;
    }

    for (const job of jobs) {
      armTimer(job, job.nextAt, scheduledRevision);
    }
  };

  void scheduleAll();
  return {
    stop: () => {
      stopped = true;
      revision += 1;
      clearAll();
    },
    reschedule: () => void scheduleAll(),
  };
}

const externalSyncLogger = logger.createLogger("externalSyncScheduler");
const recordExportLogger = logger.createLogger("recordExportScheduler");

function startExternalSync() {
  return createFixedScheduler({
    logger: externalSyncLogger,
    loadJobs: async () => {
      const features = await licenseService.getEffectiveLicensedFeatures();
      const rows = await db.query(
        `SELECT event_type, push_mode, push_time, push_interval_seconds
         FROM active_external_sync_configs
         ORDER BY id ASC`,
        [],
      );
      if (!rows?.length) return [];

      const jobs = [];
      const byTime = new Map();

      for (const row of rows) {
        if (!isExportEventTypeLicensed(features, row.event_type)) continue;

        if (String(row.push_mode ?? "").trim().toLowerCase() === PUSH_MODE_REALTIME) {
          const intervalSeconds = clampPushIntervalSeconds(row.push_interval_seconds);
          const eventType = row.event_type;
          let hasBacklog = false;
          jobs.push({
            key: `external-sync-rt-${eventType}`,
            nextAt: nextRealtimeRunAt(intervalSeconds),
            nextAfterRun: () => hasBacklog ? DateTime.now().setZone(ZONE).plus({ seconds: 1 }) : nextRealtimeRunAt(intervalSeconds),
            run: async () => {
              try {
                hasBacklog = Boolean((await runExternalSyncOnce(eventType)).hasMore);
              } catch (err) {
                hasBacklog = false;
                externalSyncLogger.warn("資料庫對接執行失敗", {
                  eventType,
                  error: err?.message || String(err),
                });
              }
            },
          });
          continue;
        }

        const time = String(row.push_time ?? "").slice(0, 5);
        if (!/^\d{2}:\d{2}$/.test(time)) {
          externalSyncLogger.warn("略過無效固定推播時間", {
            eventType: row.event_type,
            pushTime: row.push_time,
          });
          continue;
        }
        if (!byTime.has(time)) byTime.set(time, []);
        byTime.get(time).push(row.event_type);
      }

      for (const [timeHHmm, eventTypes] of byTime.entries()) {
        let backlog = [];
        jobs.push({
          key: `external-sync-${timeHHmm}`,
          nextAt: computeNextDailyRunAt(timeHHmm),
          nextAfterRun: () => backlog.length ? DateTime.now().setZone(ZONE).plus({ seconds: 1 }) : computeNextDailyRunAt(timeHHmm),
          run: async () => {
            const current = backlog.length ? backlog : eventTypes;
            backlog = [];
            for (const eventType of current) {
              try {
                if ((await runExternalSyncOnce(eventType)).hasMore) backlog.push(eventType);
              } catch (err) {
                externalSyncLogger.warn("資料庫對接執行失敗", {
                  eventType,
                  error: err?.message || String(err),
                });
              }
            }
          },
        });
      }

      return jobs;
    },
  });

}

function startRecordExport() {
  return createFixedScheduler({
    logger: recordExportLogger,
    loadJobs: async () => {
      const features = await licenseService.getEffectiveLicensedFeatures();
      const rules = await recordExportService.listScheduledRules();
      if (!rules?.length) return [];

      const byKey = new Map();
      for (const rule of rules) {
        if (!isExportEventTypeLicensed(features, rule.event_type)) continue;

        const freq = normalizeScheduleFreq(rule.schedule_freq) || "daily";
        if (freq === "interval") {
          const intervalSeconds = clampExportIntervalSeconds(rule.export_interval_seconds);
          const key = `record-export-interval-${intervalSeconds}`;
          if (!byKey.has(key)) {
            byKey.set(key, {
              key,
              kind: "interval",
              intervalSeconds,
              firstDueAt: nextExportIntervalRunAt(intervalSeconds),
              ruleIds: [],
            });
          }
          const group = byKey.get(key);
          if (rule.interval_exported_through) {
            const dueAt = DateTime.fromJSDate(rule.interval_exported_through).setZone(ZONE).plus({ seconds: intervalSeconds });
            if (dueAt < group.firstDueAt) group.firstDueAt = dueAt;
          }
          group.ruleIds.push(rule.id);
          continue;
        }
        const time = String(rule.export_time).slice(0, 5);
        const day = rule.schedule_day != null ? Number(rule.schedule_day) : 0;
        const key = `record-export-${freq}-${day || 0}-${time}`;
        if (!byKey.has(key)) {
          byKey.set(key, {
            key,
            kind: "fixed",
            freq,
            day: rule.schedule_day,
            timeHHmm: time,
            ruleIds: [],
          });
        }
        byKey.get(key).ruleIds.push(rule.id);
      }

      return [...byKey.values()].map((group) => {
        const resolveNext =
          group.kind === "interval"
            ? () => nextExportIntervalRunAt(group.intervalSeconds)
            : () =>
                computeNextExportRunAt({
                  scheduleFreq: group.freq,
                  scheduleDay: group.day,
                  timeHHmm: group.timeHHmm,
                });
        return {
          key: group.key,
          nextAt: group.firstDueAt ?? resolveNext(),
          nextAfterRun: resolveNext,
          run: async () => {
            for (const ruleId of group.ruleIds) {
              try {
                await recordExportService.runRecordExportRule(ruleId);
              } catch (err) {
                recordExportLogger.warn("記錄轉存規則執行失敗", {
                  ruleId,
                  error: err?.message || String(err),
                });
              }
            }
          },
        };
      });
    },
  });

}

module.exports = {
  startExternalSync,
  startRecordExport,
};
