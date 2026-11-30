/**
 * 能源用量彙總：跨桶累積差分 + TOU（營運日界 Asia/Taipei）
 */
const db = require("../../database/db");
const energySettingsService = require("./energySettingsService");
const { classifyTouBand } = require("../../constants/taipowerTouDefaults");
const {
  startOfOperaDay,
  startOfOperaMonth,
  startOfOperaHour,
  previousOperaDayRange,
  operaMonthRange,
  previousOperaHourRange,
  eachOperaHour,
  eachOperaDay,
  eachOperaMonth,
  defaultRebuildFrom,
} = require("../../utils/energyTime");
const logger = require("../../utils/logger").createLogger(
  "energyAggregationService",
);

const parseData = (raw) =>
  typeof raw === "string" ? JSON.parse(raw) : raw || {};

/**
 * 跨桶差分：基準＝periodStart 前最近一筆；終點＝[start,end) 內最後一筆。
 * 無終點 → 全 null（不寫假 0）。無基準但有桶內讀數 → cold-start 用桶內首筆。
 */
async function computeDeltaForDevice(deviceId, periodStart, periodEnd) {
  const empty = {
    delta_energy_kwh: null,
    delta_water_m3: null,
    max_power_kw: null,
    max_demand_kw: null,
    meter_reset: false,
  };

  const inBucket = await db.query(
    `
    SELECT recorded_at, data
    FROM energy_readings
    WHERE device_id = $1
      AND recorded_at >= $2
      AND recorded_at < $3
    ORDER BY recorded_at ASC
    `,
    [deviceId, periodStart, periodEnd],
  );

  if (!inBucket?.length) return empty;

  const baselineRows = await db.query(
    `
    SELECT recorded_at, data
    FROM energy_readings
    WHERE device_id = $1
      AND recorded_at < $2
    ORDER BY recorded_at DESC
    LIMIT 1
    `,
    [deviceId, periodStart],
  );

  const endRow = inBucket[inBucket.length - 1];
  const endData = parseData(endRow.data);
  const baselineRow = baselineRows?.[0] || null;
  const startData = baselineRow
    ? parseData(baselineRow.data)
    : parseData(inBucket[0].data);

  const diff = (a, b) => {
    if (typeof a !== "number" || typeof b !== "number") return null;
    const d = b - a;
    if (d < 0) {
      logger.warn("累積量負差（視為換表／溢位）", { deviceId, a, b });
      return { value: 0, reset: true };
    }
    return { value: d, reset: false };
  };

  const energy = diff(startData?.active_energy, endData?.active_energy);
  const water = diff(startData?.water_volume, endData?.water_volume);

  let maxPower = null;
  let maxDemand = null;
  for (const r of inBucket) {
    const data = parseData(r.data);
    if (typeof data?.active_power === "number") {
      maxPower =
        maxPower == null ? data.active_power : Math.max(maxPower, data.active_power);
    }
    if (typeof data?.demand === "number") {
      maxDemand =
        maxDemand == null ? data.demand : Math.max(maxDemand, data.demand);
    }
  }

  return {
    delta_energy_kwh: energy ? energy.value : null,
    delta_water_m3: water ? water.value : null,
    max_power_kw: maxPower,
    max_demand_kw: maxDemand,
    meter_reset: Boolean(energy?.reset || water?.reset),
  };
}

async function upsertBucket({ deviceId, bucketType, bucketAt, periodEnd, tariff }) {
  let deltas;
  let tou_peak_kwh = null;
  let tou_semi_peak_kwh = null;
  let tou_off_peak_kwh = null;
  let coverage = null;

  if (bucketType === "day" || bucketType === "month") {
    const childType = bucketType === "day" ? "hour" : "day";
    // 進行中的日桶仍以完整營運日為準，避免月桶把今天計為完整。
    const expected = childType === "hour" ? 24 : eachOperaDay(bucketAt, periodEnd).length;
    const childRows = await db.query(
      `
      SELECT
        COUNT(*)::int AS n,
        COUNT(*) FILTER (WHERE
          (delta_energy_kwh IS NOT NULL OR delta_water_m3 IS NOT NULL)
          AND ($2 = 'hour' OR data #> '{coverage,complete}' = 'true'::jsonb)
        )::int AS covered,
        SUM(tou_peak_kwh) AS peak,
        SUM(tou_semi_peak_kwh) AS semi,
        SUM(tou_off_peak_kwh) AS off,
        SUM(delta_energy_kwh) AS energy,
        SUM(delta_water_m3) AS water,
        MAX(max_power_kw) AS max_power,
        MAX(max_demand_kw) AS max_demand,
        BOOL_OR(data -> 'meter_reset' = 'true'::jsonb) AS meter_reset
      FROM energy_usage_aggregated
      WHERE device_id = $1
        AND bucket_type = $2
        AND bucket_at >= $3
        AND bucket_at < $4
      `,
      [deviceId, childType, bucketAt, periodEnd],
    );
    const c = childRows?.[0];
    const childCount = Number(c?.covered) || 0;
    coverage = {
      child_type: childType,
      child_count: childCount,
      expected,
      complete: expected > 0 && childCount === expected,
    };
    if (Number(c?.n) > 0) {
      deltas = {
        delta_energy_kwh: c.energy,
        delta_water_m3: c.water,
        max_power_kw: c.max_power,
        max_demand_kw: c.max_demand,
        meter_reset: c.meter_reset,
      };
      tou_peak_kwh = c.peak;
      tou_semi_peak_kwh = c.semi;
      tou_off_peak_kwh = c.off;
    }
  }

  deltas ??= await computeDeltaForDevice(deviceId, bucketAt, periodEnd);
  if (bucketType === "hour" && deltas.delta_energy_kwh != null) {
    const band = classifyTouBand(bucketAt, tariff);
    tou_peak_kwh = band === "peak" ? deltas.delta_energy_kwh : 0;
    tou_semi_peak_kwh = band === "semi_peak" ? deltas.delta_energy_kwh : 0;
    tou_off_peak_kwh = band === "off_peak" ? deltas.delta_energy_kwh : 0;
  }
  const meta = {};
  if (coverage) meta.coverage = coverage;
  if (deltas.meter_reset) meta.meter_reset = true;

  await db.query(
    `
    INSERT INTO energy_usage_aggregated (
      device_id, bucket_type, bucket_at,
      delta_energy_kwh, delta_water_m3,
      tou_peak_kwh, tou_semi_peak_kwh, tou_off_peak_kwh,
      max_power_kw, max_demand_kw, data
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
    ON CONFLICT (device_id, bucket_type, bucket_at)
    DO UPDATE SET
      delta_energy_kwh = EXCLUDED.delta_energy_kwh,
      delta_water_m3 = EXCLUDED.delta_water_m3,
      tou_peak_kwh = EXCLUDED.tou_peak_kwh,
      tou_semi_peak_kwh = EXCLUDED.tou_semi_peak_kwh,
      tou_off_peak_kwh = EXCLUDED.tou_off_peak_kwh,
      max_power_kw = EXCLUDED.max_power_kw,
      max_demand_kw = EXCLUDED.max_demand_kw,
      data = EXCLUDED.data,
      created_at = CURRENT_TIMESTAMP
    `,
    [
      deviceId,
      bucketType,
      bucketAt,
      deltas.delta_energy_kwh,
      deltas.delta_water_m3,
      tou_peak_kwh,
      tou_semi_peak_kwh,
      tou_off_peak_kwh,
      deltas.max_power_kw,
      deltas.max_demand_kw,
      JSON.stringify(meta),
    ],
  );
}

async function computeAndSaveBucket(bucketType, bucketAt, periodEnd, config) {
  for (const deviceId of config.include_device_ids || []) {
    try {
      await upsertBucket({
        deviceId,
        bucketType,
        bucketAt,
        periodEnd,
        tariff: config.electricity_tariff,
      });
    } catch (err) {
      logger.warn("彙總失敗", { deviceId, bucketType, error: err.message });
    }
  }
}

/** 已結束上一營運小時 */
async function computeAndSaveHour(now = new Date()) {
  const { start, end } = previousOperaHourRange(now);
  const { config } = await energySettingsService.getSettings();
  await computeAndSaveBucket("hour", start, end, config);
}

async function upsertPartialCurrentHour(now = new Date()) {
  const bucketAt = startOfOperaHour(now);
  const { config } = await energySettingsService.getSettings();
  await computeAndSaveBucket("hour", bucketAt, now, config);
}

/** 日結：先補齊昨日各 hour → day → month */
async function computeAndSaveDay(now = new Date()) {
  const { start: dayStart, end: dayEnd } = previousOperaDayRange(now);
  const { config } = await energySettingsService.getSettings();
  for (const hourAt of eachOperaHour(dayStart, dayEnd)) {
    const hourEnd = new Date(hourAt.getTime() + 3600_000);
    await computeAndSaveBucket("hour", hourAt, hourEnd, config);
  }
  await computeAndSaveBucket("day", dayStart, dayEnd, config);

  const { start: monthAt, end: monthEnd } = operaMonthRange(dayStart);
  await computeAndSaveBucket("month", monthAt, monthEnd, config);
}

/**
 * 重建區間彙總：先 hour，再 day，再 month
 * @param {{ from?: Date|string, to?: Date|string }} [opts]
 */
async function rebuildAggregates(opts = {}) {
  const now = new Date();
  const from = opts.from ? new Date(opts.from) : defaultRebuildFrom(now, 7);
  const to = opts.to ? new Date(opts.to) : now;
  const { config } = await energySettingsService.getSettings();
  logger.info("開始重建能源彙總", {
    from: from.toISOString(),
    to: to.toISOString(),
  });

  const hourEndBound = new Date(
    Math.max(to.getTime(), startOfOperaHour(now).getTime() + 1),
  );
  for (const hourAt of eachOperaHour(from, hourEndBound)) {
    if (hourAt.getTime() > startOfOperaHour(now).getTime()) break;
    const periodEnd = new Date(hourAt.getTime() + 3600_000);
    const end = periodEnd > now ? now : periodEnd;
    if (end.getTime() <= hourAt.getTime()) continue;
    await computeAndSaveBucket("hour", hourAt, end, config);
  }

  const dayFrom = startOfOperaDay(from);
  const todayStart = startOfOperaDay(now);
  const dayEndBound = new Date(todayStart.getTime() + 86_400_000);
  for (const dayAt of eachOperaDay(dayFrom, dayEndBound)) {
    const dayEnd = new Date(dayAt.getTime() + 86_400_000);
    await computeAndSaveBucket(
      "day",
      dayAt,
      dayAt.getTime() === todayStart.getTime() ? now : dayEnd,
      config,
    );
  }

  for (const monthAt of eachOperaMonth(dayFrom, dayEndBound)) {
    const { end: monthEnd } = operaMonthRange(monthAt);
    await computeAndSaveBucket("month", monthAt, monthEnd, config);
  }

  logger.info("能源彙總重建完成");
  return { from, to };
}

/** 重建本月（費率變更後） */
async function rebuildCurrentMonth(now = new Date()) {
  return rebuildAggregates({ from: startOfOperaMonth(now), to: now });
}

async function queryAggregated({ deviceIds, bucketType, startTime, endTime }) {
  const ids = (deviceIds || []).map((x) => Number(x)).filter(Number.isFinite);
  if (ids.length === 0) return [];
  const rows = await db.query(
    `
    SELECT *
    FROM energy_usage_aggregated
    WHERE device_id = ANY($1::int[])
      AND bucket_type = $2
      AND bucket_at >= $3
      AND bucket_at < $4
    ORDER BY bucket_at ASC, device_id ASC
    `,
    [ids, bucketType, new Date(startTime), new Date(endTime)],
  );
  return rows || [];
}

async function computeHourDeltasFromRaw(deviceId, startTime, endTime) {
  const start = new Date(startTime);
  const end = new Date(endTime);
  const out = [];
  const { config } = await energySettingsService.getSettings();
  for (const cursor of eachOperaHour(start, end)) {
    const periodEnd = new Date(cursor.getTime() + 3600_000);
    const sliceEnd = periodEnd > end ? end : periodEnd;
    const deltas = await computeDeltaForDevice(deviceId, cursor, sliceEnd);
    if (deltas.delta_energy_kwh != null || deltas.delta_water_m3 != null) {
      const band = classifyTouBand(cursor, config.electricity_tariff);
      out.push({
        device_id: deviceId,
        bucket_type: "hour",
        bucket_at: cursor,
        delta_energy_kwh: deltas.delta_energy_kwh,
        delta_water_m3: deltas.delta_water_m3,
        max_power_kw: deltas.max_power_kw,
        max_demand_kw: deltas.max_demand_kw,
        tou_peak_kwh: band === "peak" ? deltas.delta_energy_kwh : 0,
        tou_semi_peak_kwh: band === "semi_peak" ? deltas.delta_energy_kwh : 0,
        tou_off_peak_kwh: band === "off_peak" ? deltas.delta_energy_kwh : 0,
      });
    }
  }
  return out;
}

module.exports = {
  computeDeltaForDevice,
  computeAndSaveHour,
  upsertPartialCurrentHour,
  computeAndSaveDay,
  rebuildAggregates,
  rebuildCurrentMonth,
  queryAggregated,
  computeHourDeltasFromRaw,
};
