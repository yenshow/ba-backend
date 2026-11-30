/**
 * 能源營運時界 SSOT：Asia/Taipei（DB 仍存 UTC Date／timestamptz）
 */
const { DateTime } = require("luxon");

const ENERGY_TZ = "Asia/Taipei";

const toDt = (input = new Date()) => {
  const dt =
    input instanceof DateTime
      ? input
      : DateTime.fromJSDate(input instanceof Date ? input : new Date(input), {
          zone: "utc",
        });
  return dt.setZone(ENERGY_TZ);
};

/** 營運日 00:00（回傳 UTC Date） */
const startOfOperaDay = (input = new Date()) =>
  toDt(input).startOf("day").toUTC().toJSDate();

/** 營運月 1 日 00:00 */
const startOfOperaMonth = (input = new Date()) =>
  toDt(input).startOf("month").toUTC().toJSDate();

/** 營運年 1 月 1 日 00:00 */
const startOfOperaYear = (input = new Date()) =>
  toDt(input).startOf("year").toUTC().toJSDate();

/** 營運整點 */
const startOfOperaHour = (input = new Date()) =>
  toDt(input).startOf("hour").toUTC().toJSDate();

/** 半開 [dayStart, dayEnd) */
const operaDayRange = (input = new Date()) => {
  const start = startOfOperaDay(input);
  const end = toDt(input).startOf("day").plus({ days: 1 }).toUTC().toJSDate();
  return { start, end };
};

/** 昨日營運日半開區間 */
const previousOperaDayRange = (input = new Date()) => {
  const yesterday = toDt(input).minus({ days: 1 });
  return operaDayRange(yesterday.toJSDate());
};

/** 營運月半開 [monthStart, nextMonth) */
const operaMonthRange = (input = new Date()) => {
  const start = startOfOperaMonth(input);
  const end = toDt(input).startOf("month").plus({ months: 1 }).toUTC().toJSDate();
  return { start, end };
};

/** 已結束的上一營運小時 [bucketAt, periodEnd) */
const previousOperaHourRange = (input = new Date()) => {
  const end = startOfOperaHour(input);
  const start = toDt(end).minus({ hours: 1 }).toUTC().toJSDate();
  return { start, end };
};

/**
 * 由 from（含）到 to（不含）列舉營運小時起點
 * @param {Date|string} from
 * @param {Date|string} to
 * @returns {Date[]}
 */
const eachOperaHour = (from, to) => {
  const out = [];
  let cursor = startOfOperaHour(from);
  const endMs = new Date(to).getTime();
  while (cursor.getTime() < endMs) {
    out.push(cursor);
    cursor = toDt(cursor).plus({ hours: 1 }).toUTC().toJSDate();
  }
  return out;
};

/**
 * 由 from（含）到 to（不含）列舉營運日起點
 */
const eachOperaDay = (from, to) => {
  const out = [];
  let cursor = startOfOperaDay(from);
  const endMs = new Date(to).getTime();
  while (cursor.getTime() < endMs) {
    out.push(cursor);
    cursor = toDt(cursor).plus({ days: 1 }).toUTC().toJSDate();
  }
  return out;
};

/**
 * 由 from（含）到 to（不含）列舉營運月起點
 */
const eachOperaMonth = (from, to) => {
  const out = [];
  let cursor = startOfOperaMonth(from);
  const endMs = new Date(to).getTime();
  while (cursor.getTime() < endMs) {
    out.push(cursor);
    cursor = toDt(cursor).plus({ months: 1 }).toUTC().toJSDate();
  }
  return out;
};

/** 重建範圍：本月 1 日～now 與近 N 天的聯集起點 */
const defaultRebuildFrom = (now = new Date(), recentDays = 7) => {
  const monthStart = startOfOperaMonth(now);
  const recentStart = toDt(now).minus({ days: recentDays }).startOf("day").toUTC().toJSDate();
  return monthStart.getTime() <= recentStart.getTime() ? monthStart : recentStart;
};

module.exports = {
  ENERGY_TZ,
  startOfOperaDay,
  startOfOperaMonth,
  startOfOperaYear,
  startOfOperaHour,
  operaDayRange,
  previousOperaDayRange,
  operaMonthRange,
  previousOperaHourRange,
  eachOperaHour,
  eachOperaDay,
  eachOperaMonth,
  defaultRebuildFrom,
};
