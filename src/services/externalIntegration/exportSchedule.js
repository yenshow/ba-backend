/**
 * 轉存排程：頻率（daily／weekly／monthly／interval）
 * - fixed（日／週／月）：錨點日 00:00 資料窗；觸發時刻 HH:mm 只影響 nextAt
 * - interval：每 N 秒觸發；資料窗 [now−interval, now)
 * 對接（sync）固定推播共用 computeNextDailyRunAt；即時推播由 scheduler 以間隔重排。
 */
const { DateTime } = require("luxon");

const ZONE = "Asia/Taipei";
const FREQS = new Set(["daily", "weekly", "monthly", "interval"]);

/** 資料庫對接推播 */
const PUSH_MODE_FIXED = "fixed";
const PUSH_MODE_REALTIME = "realtime";
const MIN_PUSH_INTERVAL_SECONDS = 3;
const MAX_PUSH_INTERVAL_SECONDS = 1800;

/** 記錄轉存間隔：最短 1 分鐘、最長 24 小時 */
const MIN_EXPORT_INTERVAL_SECONDS = 60;
const MAX_EXPORT_INTERVAL_SECONDS = 24 * 60 * 60;
const DEFAULT_EXPORT_INTERVAL_SECONDS = 30 * 60;

function normalizePushMode(raw) {
  const v = String(raw ?? PUSH_MODE_FIXED).trim().toLowerCase();
  if (v === PUSH_MODE_REALTIME) return PUSH_MODE_REALTIME;
  if (!v || v === PUSH_MODE_FIXED) return PUSH_MODE_FIXED;
  return "";
}

function clampIntervalSeconds(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clampPushIntervalSeconds(raw) {
  return clampIntervalSeconds(
    raw,
    MIN_PUSH_INTERVAL_SECONDS,
    MAX_PUSH_INTERVAL_SECONDS,
    MIN_PUSH_INTERVAL_SECONDS,
  );
}

function clampExportIntervalSeconds(raw) {
  return clampIntervalSeconds(
    raw,
    MIN_EXPORT_INTERVAL_SECONDS,
    MAX_EXPORT_INTERVAL_SECONDS,
    DEFAULT_EXPORT_INTERVAL_SECONDS,
  );
}

/** 對接即時／轉存間隔共用：now + N 秒 */
function nextIntervalRunAt(intervalSeconds, now = DateTime.now().setZone(ZONE)) {
  const base =
    now instanceof DateTime ? now.setZone(ZONE) : DateTime.fromJSDate(now).setZone(ZONE);
  const sec = Math.max(1, Math.trunc(Number(intervalSeconds) || 1));
  return base.plus({ seconds: sec });
}

function nextRealtimeRunAt(intervalSeconds, now = DateTime.now().setZone(ZONE)) {
  return nextIntervalRunAt(clampPushIntervalSeconds(intervalSeconds), now);
}

function nextExportIntervalRunAt(intervalSeconds, now = DateTime.now().setZone(ZONE)) {
  return nextIntervalRunAt(clampExportIntervalSeconds(intervalSeconds), now);
}

function normalizeScheduleFreq(raw) {
  const v = String(raw ?? "daily").trim().toLowerCase();
  return FREQS.has(v) ? v : "";
}

/** weekly: 1–7 (ISO)；monthly: 1–31；daily／interval: null */
function normalizeScheduleDay(freq, raw) {
  if (freq === "daily" || freq === "interval") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const day = Math.trunc(n);
  if (freq === "weekly" && day >= 1 && day <= 7) return day;
  if (freq === "monthly" && day >= 1 && day <= 31) return day;
  return null;
}

function parseHHmm(timeHHmm) {
  const [hh, mm] = String(timeHHmm || "00:00")
    .trim()
    .split(":")
    .map((v) => Number(v));
  return {
    hour: Number.isFinite(hh) ? hh : 0,
    minute: Number.isFinite(mm) ? mm : 0,
  };
}

function clampMonthDay(dt, dayOfMonth) {
  const dim = dt.daysInMonth;
  const d = Math.min(Math.max(1, dayOfMonth), dim);
  return dt.set({ day: d, hour: 0, minute: 0, second: 0, millisecond: 0 });
}

/** curr 錨點：最近一個「排程日 00:00」且 ≤ 今日 */
function currentAnchorAt(now, freq, scheduleDay) {
  const today = now.setZone(ZONE).startOf("day");
  if (freq === "daily") return today;

  if (freq === "weekly") {
    const wd = today.weekday;
    const delta = wd >= scheduleDay ? wd - scheduleDay : wd - scheduleDay + 7;
    return today.minus({ days: delta });
  }

  const thisMonth = clampMonthDay(today.startOf("month"), scheduleDay);
  if (today >= thisMonth) return thisMonth;
  return clampMonthDay(today.minus({ months: 1 }).startOf("month"), scheduleDay);
}

function previousAnchor(curr, freq, scheduleDay) {
  if (freq === "daily") return curr.minus({ days: 1 });
  if (freq === "weekly") return curr.minus({ weeks: 1 });
  return clampMonthDay(curr.minus({ months: 1 }).startOf("month"), scheduleDay);
}

/**
 * @returns {{ start: Date, end: Date, startIso: string, endIso: string }}
 */
function resolveExportWindow({
  scheduleFreq = "daily",
  scheduleDay = null,
  exportIntervalSeconds = null,
  now = new Date(),
}) {
  const freq = normalizeScheduleFreq(scheduleFreq) || "daily";
  const zonedNow = DateTime.fromJSDate(now).setZone(ZONE);
  if (freq === "interval") {
    const sec = clampExportIntervalSeconds(exportIntervalSeconds);
    const end = zonedNow;
    const start = end.minus({ seconds: sec });
    return {
      start: start.toJSDate(),
      end: end.toJSDate(),
      startIso: start.toISO(),
      endIso: end.toISO(),
    };
  }
  const day = normalizeScheduleDay(freq, scheduleDay);
  const curr = currentAnchorAt(zonedNow, freq, day ?? 1);
  const prev = previousAnchor(curr, freq, day ?? 1);
  return {
    start: prev.toJSDate(),
    end: curr.toJSDate(),
    startIso: prev.toISO(),
    endIso: curr.toISO(),
  };
}

/** 下一次觸發：固定＝排程日 + HH:mm；間隔＝now + interval */
function computeNextExportRunAt({
  scheduleFreq = "daily",
  scheduleDay = null,
  timeHHmm = "00:00",
  exportIntervalSeconds = null,
  now = DateTime.now().setZone(ZONE),
}) {
  const freq = normalizeScheduleFreq(scheduleFreq) || "daily";
  if (freq === "interval") {
    return nextExportIntervalRunAt(exportIntervalSeconds, now);
  }
  const day = normalizeScheduleDay(freq, scheduleDay);
  const { hour, minute } = parseHHmm(timeHHmm);
  const zonedNow =
    now instanceof DateTime ? now.setZone(ZONE) : DateTime.fromJSDate(now).setZone(ZONE);
  const atTime = (dayDt) =>
    dayDt.set({ hour, minute, second: 0, millisecond: 0 });

  if (freq === "daily") {
    let next = atTime(zonedNow.startOf("day"));
    if (next <= zonedNow.plus({ seconds: 1 })) next = next.plus({ days: 1 });
    return next;
  }

  if (freq === "weekly") {
    const target = day ?? 5;
    const delta = (target - zonedNow.weekday + 7) % 7;
    let candidate = atTime(zonedNow.startOf("day").plus({ days: delta }));
    if (candidate <= zonedNow.plus({ seconds: 1 })) {
      candidate = candidate.plus({ weeks: 1 });
    }
    return candidate;
  }

  const targetDay = day ?? 1;
  let candidate = atTime(clampMonthDay(zonedNow.startOf("month"), targetDay));
  if (candidate <= zonedNow.plus({ seconds: 1 })) {
    candidate = atTime(
      clampMonthDay(zonedNow.plus({ months: 1 }).startOf("month"), targetDay),
    );
  }
  return candidate;
}

function computeNextDailyRunAt(timeHHmm, zone = ZONE) {
  return computeNextExportRunAt({
    scheduleFreq: "daily",
    timeHHmm,
    now: DateTime.now().setZone(zone),
  });
}

module.exports = {
  ZONE,
  PUSH_MODE_FIXED,
  PUSH_MODE_REALTIME,
  MIN_PUSH_INTERVAL_SECONDS,
  MAX_PUSH_INTERVAL_SECONDS,
  MIN_EXPORT_INTERVAL_SECONDS,
  MAX_EXPORT_INTERVAL_SECONDS,
  DEFAULT_EXPORT_INTERVAL_SECONDS,
  normalizePushMode,
  clampIntervalSeconds,
  clampPushIntervalSeconds,
  nextIntervalRunAt,
  nextRealtimeRunAt,
  clampExportIntervalSeconds,
  nextExportIntervalRunAt,
  normalizeScheduleFreq,
  normalizeScheduleDay,
  resolveExportWindow,
  computeNextExportRunAt,
  computeNextDailyRunAt,
};
