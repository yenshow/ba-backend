/**
 * 能源營運日界＋跨桶差分
 *
 *   node tests/energy/energyTimeAndDelta.test.js
 */
const assert = require("node:assert/strict");
const {
  startOfOperaDay,
  startOfOperaHour,
  ENERGY_TZ,
} = require("../../src/utils/energyTime");
const { DateTime } = require("luxon");

const run = () => {
  assert.equal(ENERGY_TZ, "Asia/Taipei");

  // UTC 2026-07-06 16:00 = Taipei 2026-07-07 00:00 → 營運日為 7/7
  const utc1600 = new Date(Date.UTC(2026, 6, 6, 16, 0, 0, 0));
  const dayStart = startOfOperaDay(utc1600);
  assert.equal(
    DateTime.fromJSDate(dayStart, { zone: "utc" }).setZone(ENERGY_TZ).toISODate(),
    "2026-07-07",
  );

  // UTC 2026-07-06 15:59 = Taipei 2026-07-06 23:59 → 營運日仍為 7/6
  const utc1559 = new Date(Date.UTC(2026, 6, 6, 15, 59, 0, 0));
  assert.equal(
    DateTime.fromJSDate(startOfOperaDay(utc1559), { zone: "utc" })
      .setZone(ENERGY_TZ)
      .toISODate(),
    "2026-07-06",
  );

  const hour = startOfOperaHour(utc1600);
  assert.equal(
    DateTime.fromJSDate(hour, { zone: "utc" }).setZone(ENERGY_TZ).toFormat("HH:mm"),
    "00:00",
  );

  // 重分類：錯誤儲存的 tou 欄不應主導金額（見 energyReferenceBill）
  const {
    calcReferenceElectricityCost,
  } = require("../../src/services/energy/energyReferenceBill");
  const {
    buildTaipowerTariff,
  } = require("../../src/constants/taipowerTouDefaults");
  const two = buildTaipowerTariff("two_stage");
  // Taipei 週一 10:00 夏月 → two_stage peak；列上卻寫成 semi
  const ts = new Date(Date.UTC(2026, 6, 6, 2, 0, 0, 0)); // 10:00 Taipei
  const bill = calcReferenceElectricityCost(
    [
      {
        bucket_at: ts,
        delta_energy_kwh: 10,
        tou_peak_kwh: 0,
        tou_semi_peak_kwh: 10,
        tou_off_peak_kwh: 0,
      },
    ],
    two,
  );
  assert.equal(bill.peak_kwh, 10);
  assert.equal(bill.semi_peak_kwh, 0);
};

run();
console.log("energyTimeAndDelta tests passed");
