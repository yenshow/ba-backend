/**
 * 站級需量：dashboard／契約告警共用（含新鮮度）
 */
const energyReadingsService = require("./energyReadingsService");

/** 與電表狀態 online 視窗對齊 */
const DEMAND_FRESH_MS = 15 * 60_000;

const parseData = (raw) =>
  typeof raw === "string" ? JSON.parse(raw) : raw || {};

/**
 * @param {number[]} includeIds
 * @param {{
 *   maxAgeMs?: number,
 *   now?: Date,
 *   liveSamples?: Map<number, { demand?: number, active_power?: number, recordedAt?: Date }>,
 * }} [opts]
 * liveSamples：monitor 當輪採集；有則優先於 DB latest
 */
async function computeStationDemand(includeIds, opts = {}) {
  const maxAgeMs = opts.maxAgeMs ?? DEMAND_FRESH_MS;
  const now = opts.now || new Date();
  const ids = (includeIds || []).map((n) => Number(n)).filter(Number.isFinite);
  const liveSamples = opts.liveSamples || null;

  let totalDemand = 0;
  let totalPower = 0;
  let hasDemand = false;
  let hasPower = false;
  let freshCount = 0;
  let staleCount = 0;
  let missingCount = 0;
  let newestMs = null;

  const needDbIds = liveSamples
    ? ids.filter((id) => !liveSamples.has(id))
    : ids;
  const latestRows =
    needDbIds.length > 0
      ? await energyReadingsService.getLatestReadings(needDbIds)
      : [];
  const byId = new Map(
    (latestRows || []).map((r) => [Number(r.device_id), r]),
  );

  for (const id of ids) {
    const live = liveSamples?.get(id);
    let demand = null;
    let power = null;
    let recordedMs = null;

    if (live) {
      demand = typeof live.demand === "number" ? live.demand : null;
      power = typeof live.active_power === "number" ? live.active_power : null;
      recordedMs = live.recordedAt
        ? new Date(live.recordedAt).getTime()
        : now.getTime();
    } else {
      const row = byId.get(id);
      if (!row) {
        missingCount += 1;
        continue;
      }
      const data = parseData(row.data);
      demand = typeof data.demand === "number" ? data.demand : null;
      power = typeof data.active_power === "number" ? data.active_power : null;
      recordedMs = new Date(row.recorded_at).getTime();
    }

    if (!Number.isFinite(recordedMs)) {
      missingCount += 1;
      continue;
    }
    if (now.getTime() - recordedMs > maxAgeMs) {
      staleCount += 1;
      continue;
    }

    freshCount += 1;
    if (newestMs == null || recordedMs > newestMs) newestMs = recordedMs;
    if (demand != null) {
      totalDemand += demand;
      hasDemand = true;
    }
    if (power != null) {
      totalPower += power;
      hasPower = true;
    }
  }

  const hasSample = hasDemand || hasPower;
  const demandKw = hasDemand ? totalDemand : hasPower ? totalPower : null;
  const source = hasDemand ? "demand" : hasPower ? "active_power" : null;
  const stale = ids.length > 0 && freshCount === 0;
  const round3 = (n) => Math.round(Number(n) * 1000) / 1000;

  return {
    demandKw: demandKw == null ? null : round3(demandKw),
    powerKw: hasPower ? round3(totalPower) : null,
    source,
    sampledAt: newestMs != null ? new Date(newestMs).toISOString() : null,
    coverage: {
      included: ids.length,
      fresh: freshCount,
      stale: staleCount,
      missing: missingCount,
    },
    stale,
    hasSample: Boolean(hasSample && freshCount > 0),
    maxAgeMs,
  };
}

module.exports = {
  DEMAND_FRESH_MS,
  computeStationDemand,
};
