/**
 * 授權用量單一實作（licenseUsage）與閘門（licenseGate）：
 * 用量計算、未設額度語意、open_all、各寫入斷言與 getUsageSummary 共用同一套邏輯。
 *
 *   node --test tests/unit/licenseUsage.test.js
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");

const licenseService = require("../../src/services/license/licenseService");
const licenseQuotaService = require("../../src/services/license/licenseQuotaService");
const usage = require("../../src/services/license/licenseUsage");
const catalog = require("../../src/constants/licenseQuotaCatalog");
const C = require("../../src/utils/apiErrorCodes");

const stubLicense = (t, overrides = {}) => {
  t.mock.method(licenseService, "getLicenseState", async () => ({
    features: [],
    quotas: {},
    expired: false,
    activationMethod: null,
    ...overrides,
  }));
};

const device = (id, typeCode, categoryCode, deviceConfig = {}, modelConfig = {}) => ({
  id,
  typeCode,
  categoryCode,
  deviceConfig,
  modelConfig,
  feature: usage.resolveQuotaFeature({ typeCode, categoryCode, deviceConfig, modelConfig }),
});

test("單位目錄：電梯＝elevator、基礎設施／能源／環境＝pool、其餘＝devices", () => {
  assert.equal(catalog.getQuotaUnit("elevator"), "elevator");
  assert.equal(catalog.getQuotaUnit("energy"), "pool");
  assert.equal(catalog.getQuotaUnit("environment"), "pool");
  assert.equal(catalog.getQuotaUnit("lighting"), "pool");
  assert.equal(catalog.getQuotaUnit("security"), "pool");
  assert.equal(catalog.getQuotaUnit("surveillance"), "devices");
  assert.equal(catalog.getUnsetLimit("multimedia"), 0);
  assert.equal(catalog.getUnsetLimit("surveillance"), null);
});

test("resolveLimit／buildLimitMap：台數上限；池內 Feature 與 maxPoints 一律不再個別限制", () => {
  const quotas = {
    surveillance: { maxDevices: 7 },
    lighting: { maxDevices: 99 },
    elevator: { maxDevices: 2, maxPoints: 30 }, // 舊格式 maxPoints 不再生效
    points_pool: { maxPoints: 500 },
  };
  assert.equal(catalog.resolveLimit(quotas, "surveillance"), 7);
  assert.equal(catalog.resolveLimit(quotas, "people_counting"), null);
  assert.equal(catalog.resolveLimit(quotas, "multimedia"), 0);
  assert.equal(catalog.resolveLimit({ multimedia: { maxDevices: 3 } }, "multimedia"), 3);
  assert.equal(catalog.resolveLimit(quotas, "elevator"), 2);
  assert.equal(catalog.resolveLimit(quotas, "elevator"), 2);
  assert.equal(catalog.resolveLimit(quotas, "lighting"), null);

  const map = catalog.buildLimitMap(quotas, ["surveillance", "lighting", "multimedia"]);
  assert.deepEqual(map.surveillance, { maxDevices: 7 });
  assert.deepEqual(map.lighting, { maxDevices: null });
  assert.deepEqual(map.multimedia, { maxDevices: 0 });

  assert.equal(catalog.resolvePoolLimit(quotas), 500);
  assert.equal(catalog.resolvePoolLimit({}), null);
  assert.equal(catalog.resolvePoolLimit({ points_pool: { maxPoints: 0 } }), 0);
});
test("設備 → Feature 對應", () => {
  assert.equal(usage.resolveQuotaFeature({ typeCode: "access_control" }), "people_counting");
  assert.equal(usage.resolveQuotaFeature({ typeCode: "video_intercom" }), "intercom");
  assert.equal(usage.resolveQuotaFeature({ typeCode: "sensor", modelConfig: {} }), "environment");
  assert.equal(
    usage.resolveQuotaFeature({ typeCode: "sensor", modelConfig: { meterKind: "electricity" } }),
    "energy",
  );
  assert.equal(usage.resolveQuotaFeature({ typeCode: "unknown" }), null);
});

test("usedUnitsFor：設備台數、可排除指定設備", () => {
  const snapshot = {
    devices: [device(1, "access_control"), device(2, "access_control"), device(3, "video_intercom")],
    systems: [],
    multimediaSeats: 0,
  };
  assert.equal(usage.usedUnitsFor(snapshot, "people_counting"), 2);
  assert.equal(usage.usedUnitsFor(snapshot, "people_counting", { excludeDeviceIds: [1] }), 1);
  assert.equal(usage.usedUnitsFor(snapshot, "intercom"), 1);
});

test("usedUnitsFor：電梯樓層 DI 點與時段簽到門禁機去重", () => {
  const snapshot = {
    devices: [],
    systems: [
      {
        id: 1,
        systemType: "elevator",
        config: { floors: [{ di_address: 1 }, { di_address: 2 }, { di_address: 2 }] },
      },
      { id: 2, systemType: "roll_call", config: { device_ids: [10, 11] } },
      { id: 3, systemType: "roll_call", config: { device_ids: [11, 12] } },
    ],
    multimediaSeats: 0,
  };
  assert.equal(usage.usedSystemUnits(snapshot, "elevator"), 2);
  assert.equal(usage.usedSystemUnits(snapshot, "elevator", { excludeSystemId: 1 }), 0);
  assert.equal(usage.usedUnitsFor(snapshot, "roll_call"), 3);
  assert.equal(usage.usedUnitsFor(snapshot, "roll_call", { excludeSystemId: 3 }), 2);
});

/** 依 SQL 區分 devices／systems 查詢的假 query */
const makeQuery = ({ systems = [], devices = [] } = {}) =>
  async (sql) => (/location_systems/.test(sql) ? systems : /devices/.test(sql) ? devices : []);

const lightingSystem = (id, addresses) => ({
  id,
  system_type: "lighting",
  system_config: {
    device_ids: [1],
    status_points: Object.fromEntries(
      addresses.map((a, i) => [`p${i}`, { registerType: "holding", address: a }]),
    ),
  },
});

test("assertSystemQuotaWithinLimit：電梯樓層 DI 點計入共用池", async (t) => {
  stubLicense(t, {
    features: ["elevator"],
    quotas: { points_pool: { maxPoints: 3 } },
  });
  const query = makeQuery({
    systems: [
      { id: 1, system_type: "elevator", system_config: { floors: [{ di_address: 1 }, { di_address: 2 }] } },
    ],
  });

  await licenseQuotaService.assertSystemQuotaWithinLimit({
    query,
    systemType: "elevator",
    nextConfig: { floors: [{ di_address: 5 }] },
  });
  await assert.rejects(
    () =>
      licenseQuotaService.assertSystemQuotaWithinLimit({
        query,
        systemType: "elevator",
        nextConfig: { floors: [{ di_address: 5 }, { di_address: 6 }] },
      }),
    (err) => {
      assert.equal(err.code, C.LICENSE_QUOTA_EXCEEDED);
      assert.equal(err.details?.feature, "points_pool");
      assert.equal(err.details?.max, 3);
      return true;
    },
  );
  // 更新同一筆系統時排除自身
  await licenseQuotaService.assertSystemQuotaWithinLimit({
    query,
    systemType: "elevator",
    excludeSystemId: 1,
    nextConfig: { floors: [{ di_address: 7 }, { di_address: 8 }, { di_address: 9 }] },
  });
});

test("共用點數池：基礎設施點＋感測器點＋電梯點合計，跨模組共用同一個上限", async (t) => {
  stubLicense(t, {
    features: ["lighting", "hvac", "environment"],
    quotas: { points_pool: { maxPoints: 5 } },
  });
  const sensor = {
    id: 7,
    type_code: "sensor",
    config: { logging: { values: [{ name: "temperature" }, { name: "humidity" }] } },
    category_code: null,
    model_config: {},
  };
  const query = makeQuery({ systems: [lightingSystem(1, [1, 2])], devices: [sensor] });

  // 已用 2（照明）＋2（環境感測器）＝4；空調再配 1 點＝5，剛好
  await licenseQuotaService.assertSystemQuotaWithinLimit({
    query,
    systemType: "hvac",
    nextConfig: lightingSystem(0, [10]).system_config,
  });
  // 再配 2 點＝6 > 5
  await assert.rejects(
    () =>
      licenseQuotaService.assertSystemQuotaWithinLimit({
        query,
        systemType: "hvac",
        nextConfig: lightingSystem(0, [10, 11]).system_config,
      }),
    (err) => err.code === C.LICENSE_QUOTA_EXCEEDED && err.details?.feature === "points_pool",
  );
});

test("共用點數池：設備寫入（環境感測器）與系統點數共用上限", async (t) => {
  stubLicense(t, { features: ["environment"], quotas: { points_pool: { maxPoints: 3 } } });
  const db = require("../../src/database/db");
  t.mock.method(db, "query", async (sql) =>
    /location_systems/.test(sql)
      ? [lightingSystem(1, [1, 2])].map((s) => ({
          id: s.id,
          system_type: s.system_type,
          system_config: s.system_config,
        }))
      : [],
  );
  const sensorConfig = { logging: { values: [{ name: "a" }, { name: "b" }] } };

  await assert.rejects(
    () =>
      licenseQuotaService.assertDeviceWriteQuota({
        featureKey: "environment",
        deviceConfig: sensorConfig,
        modelConfig: {},
      }),
    (err) => err.code === C.LICENSE_QUOTA_EXCEEDED && err.details?.used === 4,
  );
  await licenseQuotaService.assertDeviceWriteQuota({
    featureKey: "environment",
    deviceConfig: { logging: { values: [{ name: "a" }] } },
    modelConfig: {},
  });
});

test("基礎設施和電梯只計有效位址，保留位址 0", () => {
  assert.equal(usage.countSystemUnits("lighting", {
    device_ids: [1],
    status_points: {
      missing: { type: "holding", address: null },
      blank: { type: "holding", address: " " },
      fraction: { type: "holding", address: 1.5 },
      actual: { type: "input", address: 0 },
    },
  }), 1);
  assert.equal(usage.countSystemUnits("elevator", {
    floors: [{ di_address: "" }, { di_address: 0 }, { di_address: "0" }, { di_address: 1.5 }],
  }), 1);
});

test("共用點數池：跨系統同一點位全域去重", () => {
  const snapshot = {
    devices: [],
    systems: [
      { id: 1, systemType: "lighting", config: lightingSystem(1, [1, 2]).system_config },
      { id: 2, systemType: "hvac", config: lightingSystem(2, [2, 3]).system_config },
    ],
    multimediaSeats: 0,
  };
  assert.equal(usage.summarizePoolUsage(snapshot).usedPoints, 3);
});

test("點位排他：同一點位不可綁在兩個系統；LICENSE_POINT_EXCLUSIVITY=false 時放寬", async (t) => {
  stubLicense(t, { features: ["lighting", "hvac"], quotas: {} });
  const query = makeQuery({ systems: [lightingSystem(1, [1, 2])] });
  const config = require("../../src/config");
  const previous = config.license.pointExclusivity;
  t.after(() => {
    config.license.pointExclusivity = previous;
  });

  config.license.pointExclusivity = true;
  await assert.rejects(
    () =>
      licenseQuotaService.assertSystemQuotaWithinLimit({
        query,
        systemType: "hvac",
        nextConfig: lightingSystem(0, [2, 3]).system_config,
      }),
    (err) => {
      assert.equal(err.code, C.LICENSE_POINT_ALREADY_BOUND);
      assert.equal(err.statusCode, 409);
      assert.equal(err.details.total, 1);
      return true;
    },
  );
  // 更新自己的系統時，不與自己衝突
  await licenseQuotaService.assertSystemQuotaWithinLimit({
    query,
    systemType: "lighting",
    excludeSystemId: 1,
    nextConfig: lightingSystem(0, [1, 2, 3]).system_config,
  });

  config.license.pointExclusivity = false;
  await licenseQuotaService.assertSystemQuotaWithinLimit({
    query,
    systemType: "hvac",
    nextConfig: lightingSystem(0, [2, 3]).system_config,
  });
});
test("assertSystemQuotaWithinLimit：open_all 不查詢也不擋額度", async (t) => {
  stubLicense(t, { activationMethod: "open_all", features: [], quotas: {} });
  await licenseQuotaService.assertSystemQuotaWithinLimit({
    query: async () => {
      throw new Error("query should not run");
    },
    systemType: "elevator",
    nextConfig: { floors: [{ di_address: 1 }] },
  });
});
