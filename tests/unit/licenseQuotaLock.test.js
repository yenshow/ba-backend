/**
 * 額度「檢查＋寫入」並行保護：只剩 1 額度、兩筆同時新增，恰好一筆成功。
 *
 *   node --test tests/unit/licenseQuotaLock.test.js
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");

const db = require("../../src/database/db");
const licenseService = require("../../src/services/license/licenseService");
const licenseQuotaService = require("../../src/services/license/licenseQuotaService");
const { withQuotaLock, withQuotaScopes } = require("../../src/services/license/licenseQuotaLock");
const C = require("../../src/utils/apiErrorCodes");

const stubLicense = (t, overrides = {}) => {
  t.mock.method(licenseService, "getLicenseState", async () => ({
    features: ["people_counting", "lighting"],
    quotas: {},
    expired: false,
    activationMethod: null,
    ...overrides,
  }));
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("withQuotaLock：同一範圍依序執行、不同範圍互不阻塞", async () => {
  const order = [];
  const slow = withQuotaLock("a", async () => {
    order.push("a1-start");
    await delay(20);
    order.push("a1-end");
  });
  const fast = withQuotaLock("a", async () => {
    order.push("a2");
  });
  const other = withQuotaLock("b", async () => {
    order.push("b");
  });
  await Promise.all([slow, fast, other]);
  assert.ok(order.indexOf("a1-end") < order.indexOf("a2"));
  assert.ok(order.indexOf("b") < order.indexOf("a1-end"));
});

test("withQuotaLock：前一個任務失敗不會卡住後續任務", async () => {
  await assert.rejects(() =>
    withQuotaLock("c", async () => {
      throw new Error("boom");
    }),
  );
  assert.equal(await withQuotaLock("c", async () => "ok"), "ok");
});

test("設備：只剩 1 額度、兩筆同時新增，恰好一筆成功", async (t) => {
  stubLicense(t, { quotas: { people_counting: { maxDevices: 1 } } });
  const devices = [];
  const query = async (sql) => /advisory/.test(sql) ? [] :
    devices.map((d) => ({
      id: d.id,
      type_code: "access_control",
      config: {},
      category_code: null,
      model_config: {},
    }));
  t.mock.method(db, "transaction", (task) => withQuotaLock("test-devices", () => task(query)));

  const create = (id) =>
    licenseQuotaService.runWithDeviceQuota(
      { featureKey: "people_counting", deviceConfig: {}, modelConfig: {} },
      async () => {
        await delay(10);
        devices.push({ id });
      },
    );

  const results = await Promise.allSettled([create(1), create(2)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.find((r) => r.status === "rejected");
  assert.equal(rejected.reason.code, C.LICENSE_QUOTA_EXCEEDED);
  assert.equal(devices.length, 1);
});

test("設備：不佔額度（featureKey 為空）時直接寫入", async () => {
  let written = false;
  await licenseQuotaService.runWithDeviceQuota({ featureKey: null }, async () => {
    written = true;
  });
  assert.equal(written, true);
});

test("共用點數池：設備寫入與地點配點共用同一把池鎖（含 advisory lock）", async (t) => {
  const events = [];
  t.mock.method(db, "transaction", async (callback) => {
    events.push("tx-begin");
    const result = await callback(async (sql, params) => {
      events.push(["query", sql, params]);
      return [];
    });
    events.push("tx-end");
    return result;
  });

  let written = false;
  await withQuotaScopes(["points_pool", "elevator"], async () => {
    events.push("write");
    written = true;
  });

  assert.equal(written, true);
  assert.equal(events[0], "tx-begin");
  assert.match(events[1][1], /pg_advisory_xact_lock/);
  assert.deepEqual(events.slice(1, 3).map((event) => event[2][1]), ["elevator", "points_pool"]);
  assert.deepEqual(events.slice(3), ["write", "tx-end"]);

  events.length = 0;
  const existingTransaction = async (sql, params) => events.push(params[1]);
  await withQuotaScopes("surveillance", async (query) => {
    assert.equal(query, existingTransaction);
    events.push("write");
  }, existingTransaction);
  assert.deepEqual(events, ["surveillance", "write"]);
});

test("設備：環境感測器寫入走共用點數池鎖與池上限", async (t) => {
  stubLicense(t, {
    features: ["environment"],
    quotas: { points_pool: { maxPoints: 2 } },
  });
  const sensors = [];
  const query = async (sql) =>
    /location_systems|advisory/.test(sql)
      ? []
      : sensors.map((s) => ({
          id: s.id,
          type_code: "sensor",
          config: { logging: { values: [{ name: "a" }, { name: "b" }] } },
          category_code: null,
          model_config: {},
        }));
  t.mock.method(db, "transaction", (task) => withQuotaLock("test-pool", () => task(query)));

  const create = (id) =>
    licenseQuotaService.runWithDeviceQuota(
      {
        featureKey: "environment",
        deviceConfig: { logging: { values: [{ name: "a" }, { name: "b" }] } },
        modelConfig: {},
      },
      async () => {
        await delay(10);
        sensors.push({ id });
      },
    );

  const results = await Promise.allSettled([create(1), create(2)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(
    results.find((r) => r.status === "rejected").reason.code,
    C.LICENSE_QUOTA_EXCEEDED,
  );
});

test("還原設備在外層交易鎖定、讀取用量並寫入", async (t) => {
  stubLicense(t, { features: ["environment"], quotas: { points_pool: { maxPoints: 1 } } });
  t.mock.method(db, "transaction", () => assert.fail("不得另開交易"));
  t.mock.method(db, "query", () => assert.fail("用量查詢須使用還原交易"));
  const sqlLog = [];
  const query = async (sql) => {
    sqlLog.push(sql);
    return [];
  };
  await licenseQuotaService.runWithDeviceQuota({
    featureKey: "environment",
    deviceConfig: { logging: { values: [{ name: "temperature" }] } },
    query,
  }, (writeQuery) => writeQuery("UPDATE devices"));
  assert.match(sqlLog[0], /pg_advisory_xact_lock/);
  assert.match(sqlLog[1], /active_devices/);
  assert.match(sqlLog[2], /active_location_systems/);
  assert.equal(sqlLog[3], "UPDATE devices");
});

test("設備只換型號也須以交易內讀到的分類檢查授權", async (t) => {
  const { updateDevice } = require("../../src/services/devices/deviceService");
  stubLicense(t, { features: ["surveillance"] });
  const queries = [];
  t.mock.method(db, "query", () => assert.fail("設備與型號須在同一交易讀取"));
  t.mock.method(db, "transaction", (task) => task(async (sql) => {
    queries.push(sql);
    if (sql.includes("FOR UPDATE OF d")) {
      return [{ id: 1, model_id: 2, type_code: "camera", config: { type: "camera", rtsp_url: "rtsp://192.0.2.1/test" } }];
    }
    if (sql.includes("FOR SHARE")) {
      return [{ id: 3, type_code: "camera", category_code: "license_plate_recognition", config: {} }];
    }
    if (sql.includes("pg_advisory_xact_lock")) return [];
    assert.fail(sql);
  }));
  await assert.rejects(() => updateDevice(1, { model_id: 3 }), { code: C.FEATURE_NOT_LICENSED });
  assert.match(queries[0], /FOR UPDATE OF d/);
  assert.match(queries[1], /FOR SHARE/);
  assert.match(queries[2], /pg_advisory_xact_lock/);
  assert.equal(queries.length, 3);
});

test("改型號分類時先鎖型號，再用同一交易檢查現有設備", async (t) => {
  const { updateDeviceModel } = require("../../src/services/devices/deviceModelService");
  stubLicense(t, { features: ["surveillance"] });
  const queries = [];
  t.mock.method(db, "query", () => assert.fail("型號變更須沿用原交易"));
  t.mock.method(db, "transaction", (task) => task(async (sql) => {
    queries.push(sql);
    if (sql.includes("FOR UPDATE")) {
      return [{ id: 2, type_code: "camera", category_code: "surveillance_ip", config: {} }];
    }
    if (sql.includes("pg_advisory_xact_lock")) return [];
    if (sql.includes("FROM active_devices")) return [{ id: 3, type_code: "camera", config: {} }];
    assert.fail(sql);
  }));
  await assert.rejects(() => updateDeviceModel(2, { category_code: "license_plate_recognition" }),
    { code: C.FEATURE_NOT_LICENSED });
  assert.match(queries[0], /FOR UPDATE/);
  assert.match(queries[1], /pg_advisory_xact_lock/);
  assert.match(queries[2], /active_devices/);
  assert.deepEqual(queries.length, 3);
});

test("地點配點：讀用量前先取得交易內 advisory lock", async (t) => {
  stubLicense(t, { quotas: { points_pool: { maxPoints: 10 } } });
  const sqlLog = [];
  const query = async (sql) => {
    sqlLog.push(sql);
    return [];
  };

  await licenseQuotaService.assertSystemQuotaWithinLimit({
    query,
    systemType: "lighting",
    nextConfig: { status_points: {} },
  });

  assert.match(sqlLog[0], /pg_advisory_xact_lock/);
  assert.ok(sqlLog.length >= 2);
  assert.ok(sqlLog.slice(1).some((sql) => /location_systems/.test(sql)));
});
