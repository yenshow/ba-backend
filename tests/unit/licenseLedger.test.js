/**
 * 授權帳本（純函式）：有效 Feature／額度由各張 LK 授予量重新計算，天生冪等
 *
 *   node --test tests/unit/licenseLedger.test.js
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");

const ledgerLib = require("../../src/services/license/licenseLedger");

const NOW = "2026-01-01T00:00:00.000Z";

const main = (ledger, quotas, features = Object.keys(quotas)) =>
  ledgerLib.applyMain(ledger, {
    licenseKey: "MAIN-LK",
    features,
    quotas,
    serialNumber: "SN-1",
    deviceFingerprint: "fp-1",
    method: "online",
    now: NOW,
  });

const extend = (ledger, licenseKey, quotas, features = Object.keys(quotas)) =>
  ledgerLib.applyExtension(ledger, {
    licenseKey,
    features,
    quotas,
    method: "online",
    now: NOW,
  });

test("空帳本沒有任何 Feature／額度", () => {
  const eff = ledgerLib.computeEffective(ledgerLib.emptyLedger());
  assert.deepEqual(eff.features, []);
  assert.deepEqual(eff.quotas, {});
  assert.equal(eff.licenseKey, null);
  assert.deepEqual(eff.extensionKeys, []);
});

test("主授權＋副授權：額度逐欄位加總", () => {
  let ledger = main(ledgerLib.emptyLedger(), { elevator: { maxDevices: 2 } });
  ledger = extend(ledger, "EXT-1", { elevator: { maxDevices: 1 } });
  const eff = ledgerLib.computeEffective(ledger);
  assert.deepEqual(eff.quotas.elevator, { maxDevices: 3 });
  assert.equal(eff.licenseKey, "MAIN-LK");
  assert.deepEqual(eff.extensionKeys, ["EXT-1"]);
  assert.deepEqual(
    eff.licenseEntitlements.map((e) => [e.licenseKey, e.role]),
    [
      ["MAIN-LK", "main"],
      ["EXT-1", "extension"],
    ],
  );
});

test("同一張副 LK 重複套用：額度不會倍增（冪等）", () => {
  let ledger = main(ledgerLib.emptyLedger(), { lighting: { maxDevices: 10 } });
  ledger = extend(ledger, "EXT-1", { lighting: { maxDevices: 5 } });
  const once = ledgerLib.computeEffective(ledger).quotas.lighting.maxDevices;
  ledger = extend(ledger, "EXT-1", { lighting: { maxDevices: 5 } });
  ledger = extend(ledger, "EXT-1", { lighting: { maxDevices: 5 } });
  const eff = ledgerLib.computeEffective(ledger);
  assert.equal(once, 15);
  assert.equal(eff.quotas.lighting.maxDevices, 15);
  assert.equal(eff.licenseEntitlements.length, 2);
});

test("副 LK 內容更新時以新授予量取代舊授予量", () => {
  let ledger = main(ledgerLib.emptyLedger(), { lighting: { maxDevices: 10 } });
  ledger = extend(ledger, "EXT-1", { lighting: { maxDevices: 5 } });
  ledger = extend(ledger, "EXT-1", { lighting: { maxDevices: 8 } });
  assert.equal(ledgerLib.computeEffective(ledger).quotas.lighting.maxDevices, 18);
});

test("重新啟用主授權會重置帳本（副授權清空）", () => {
  let ledger = main(ledgerLib.emptyLedger(), { lighting: { maxDevices: 10 } });
  ledger = extend(ledger, "EXT-1", { lighting: { maxDevices: 5 } });
  ledger = main(ledger, { lighting: { maxDevices: 20 } });
  const eff = ledgerLib.computeEffective(ledger);
  assert.equal(eff.quotas.lighting.maxDevices, 20);
  assert.deepEqual(eff.extensionKeys, []);
});

test("未定義額度＝不限；0＝不允許", () => {
  let ledger = main(ledgerLib.emptyLedger(), { lighting: {} }, ["lighting", "hvac"]);
  ledger = extend(ledger, "EXT-1", { hvac: { maxDevices: 0 } });
  const eff = ledgerLib.computeEffective(ledger);
  assert.equal(eff.quotas.lighting?.maxDevices, undefined);
  assert.equal(eff.quotas.hvac.maxDevices, 0);
});

test("副授權缺少 licenseKey 會丟錯", () => {
  assert.throws(() =>
    ledgerLib.applyExtension(ledgerLib.emptyLedger(), { features: ["lighting"], quotas: {} }),
  );
});

test("未知 role 的授予（例如舊版 manual／legacy）直接丟棄", () => {
  const ledger = ledgerLib.normalizeLedger({
    grants: [
      { licenseKey: null, role: "manual", features: ["lighting"], quotas: {} },
      { licenseKey: null, role: "legacy", features: ["hvac"], quotas: {} },
    ],
  });
  const eff = ledgerLib.computeEffective(ledger);
  assert.deepEqual(eff.features, []);
  assert.equal(eff.licenseKey, null);
  assert.deepEqual(eff.licenseEntitlements, []);
});

test("normalizeLedger 可讀取 JSON 字串並容錯壞資料", () => {
  const ledger = main(ledgerLib.emptyLedger(), { lighting: { maxDevices: 3 } });
  const round = ledgerLib.normalizeLedger(JSON.stringify(ledger));
  assert.deepEqual(ledgerLib.computeEffective(round), ledgerLib.computeEffective(ledger));
  assert.deepEqual(ledgerLib.computeEffective(ledgerLib.normalizeLedger("{not json")).features, []);
});

test("共用點數池 quotas.points_pool.maxPoints 各 LK 加總，只保留 maxPoints", () => {
  let ledger = main(ledgerLib.emptyLedger(), { points_pool: { maxPoints: 100, maxDevices: 9 } }, ["lighting"]);
  ledger = extend(ledger, "EXT-1", { points_pool: { maxPoints: 50 } }, []);
  const eff = ledgerLib.computeEffective(ledger);
  assert.deepEqual(eff.quotas.points_pool, { maxPoints: 150 });
  assert.deepEqual(eff.licenseEntitlements[0].quotas.points_pool, { maxPoints: 100 });
  // 冪等：重複套用同一張副 LK 不倍增
  ledger = extend(ledger, "EXT-1", { points_pool: { maxPoints: 50 } }, []);
  assert.equal(ledgerLib.computeEffective(ledger).quotas.points_pool.maxPoints, 150);
});

test("舊格式欄位被丟棄：功能 key 只留 maxDevices，points_pool 只留 maxPoints", () => {
  const ledger = main(ledgerLib.emptyLedger(), { elevator: { maxDevices: 2, maxPoints: 40 }, lighting: { maxPoints: 9 } });
  assert.deepEqual(ledgerLib.computeEffective(ledger).quotas, { elevator: { maxDevices: 2 } });
});

test("共用點數池：主 100＋副 25＝125；主 0＋副 0＝0；純設備主 LK 對池貢獻 0", () => {
  let ledger = main(ledgerLib.emptyLedger(), { points_pool: { maxPoints: 100 } }, ["lighting"]);
  ledger = extend(ledger, "EXT-25", { points_pool: { maxPoints: 25 } }, ["environment"]);
  assert.equal(ledgerLib.computeEffective(ledger).quotas.points_pool.maxPoints, 125);

  let zero = main(ledgerLib.emptyLedger(), { points_pool: { maxPoints: 0 } }, ["lighting"]);
  zero = extend(zero, "EXT-0", { points_pool: { maxPoints: 0 } }, ["environment"]);
  assert.equal(ledgerLib.computeEffective(zero).quotas.points_pool.maxPoints, 0);

  let deviceOnly = main(ledgerLib.emptyLedger(), { surveillance: { maxDevices: 4 } });
  deviceOnly = extend(deviceOnly, "EXT-100", { points_pool: { maxPoints: 100 } }, ["environment"]);
  const eff = ledgerLib.computeEffective(deviceOnly);
  assert.equal(eff.quotas.points_pool.maxPoints, 100);
  assert.equal(eff.quotas.surveillance.maxDevices, 4);
  assert.deepEqual(eff.features.sort(), ["environment", "surveillance"]);
});
