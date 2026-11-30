/**
 * 參考電費：依 bucket_at＋目前 tariff 重分類 TOU，再套分季費率＋超額加價
 */
const {
  BANDS,
  getBandRate,
  isSummerUtc,
  classifyTouBand,
} = require("../../constants/taipowerTouDefaults");

const BAND_LABEL = {
  peak: "尖峰",
  semi_peak: "半尖峰",
  off_peak: "離峰",
};

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function round3(n) {
  return Math.round(Number(n || 0) * 1000) / 1000;
}

function rowTimestamp(row) {
  return row?.bucket_at || row?.timestamp || null;
}

/** 列總 kWh（有 delta 用 delta；否則加總 tou_*） */
function rowTotalKwh(row) {
  const delta = Number(row?.delta_energy_kwh);
  if (Number.isFinite(delta)) return delta;
  return (
    (Number(row?.tou_peak_kwh) || 0) +
    (Number(row?.tou_semi_peak_kwh) || 0) +
    (Number(row?.tou_off_peak_kwh) || 0)
  );
}

/**
 * 以目前 tariff 重分類：整列能量歸入 bucket_at 對應時段
 * （呼叫端應盡量傳 hour 桶；day／month 整列會依該桶起點分類）
 */
function rowBandKwh(row, band, tariff) {
  const total = rowTotalKwh(row);
  if (!total) return 0;
  const ts = rowTimestamp(row);
  if (!ts) {
    if (band === "off_peak") return total;
    return 0;
  }
  const classified = classifyTouBand(ts, tariff);
  return classified === band ? total : 0;
}

function calcReferenceElectricityCost(rows, tariff) {
  const list = Array.isArray(rows) ? rows : [];
  const totals = { peak: 0, semi_peak: 0, off_peak: 0 };
  const lineMap = new Map();

  for (const row of list) {
    const summer = isSummerUtc(rowTimestamp(row), tariff);
    const season = summer ? "summer" : "non_summer";
    for (const band of BANDS) {
      const kwh = rowBandKwh(row, band, tariff);
      if (!kwh) continue;
      totals[band] += kwh;
      const key = `${band}:${season}`;
      const cur = lineMap.get(key) || {
        band,
        season,
        kwh: 0,
        rate: getBandRate(tariff, band, summer),
      };
      cur.kwh += kwh;
      lineMap.set(key, cur);
    }
  }

  const touLineItems = Array.from(lineMap.values()).map((item) => {
    const subtotal = round2(item.kwh * item.rate);
    return {
      band: item.band,
      season: item.season,
      label: `${BAND_LABEL[item.band]}（${item.season === "summer" ? "夏月" : "非夏月"}）`,
      kwh: round3(item.kwh),
      rate: item.rate,
      subtotal,
    };
  });

  const baseAmount = round2(
    touLineItems.reduce((acc, item) => acc + item.subtotal, 0),
  );
  const totalKwh = totals.peak + totals.semi_peak + totals.off_peak;
  const threshold = Number(tariff?.excess_threshold_kwh);
  const surcharge = Number(tariff?.excess_surcharge_per_kwh);
  const excessKwh =
    Number.isFinite(threshold) && threshold > 0
      ? Math.max(0, totalKwh - threshold)
      : 0;
  const excessAmount = round2(
    excessKwh * (Number.isFinite(surcharge) ? surcharge : 0),
  );
  const amount = round2(baseAmount + excessAmount);

  return {
    isReference: true,
    currency: tariff?.currency || "TWD",
    amount,
    baseAmount,
    excessKwh: round3(excessKwh),
    excessAmount,
    peak_kwh: round3(totals.peak),
    semi_peak_kwh: round3(totals.semi_peak),
    off_peak_kwh: round3(totals.off_peak),
    touLineItems,
  };
}

module.exports = {
  calcReferenceElectricityCost,
  rowBandKwh,
  rowTotalKwh,
};
