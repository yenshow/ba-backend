/**
 * 授權帳本持久化／啟用語意：冪等、重置、副 LK 需先有主 LK、舊 license_* 鍵開機清除。
 *
 *   node --test tests/unit/licenseStore.test.js
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");

const config = require("../../src/config");
const C = require("../../src/utils/apiErrorCodes");
const settingsService = require("../../src/services/platform/settingsService");
const licenseStore = require("../../src/services/license/licenseStore");
const licenseService = require("../../src/services/license/licenseService");

/** 以記憶體取代 system_settings，關閉 open_all 並清除帳本快取 */
const useMemorySettings = (t, initial = {}) => {
  const store = new Map(Object.entries(initial));
  const previousOpenAll = config.license?.openAllFeatures;
  if (config.license) config.license.openAllFeatures = false;
  licenseStore.invalidateCache();
  t.after(() => {
    if (config.license) config.license.openAllFeatures = previousOpenAll;
    licenseStore.invalidateCache();
  });
  t.mock.method(settingsService, "getSettingsByKeys", async (keys) =>
    Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, store.get(k)])),
  );
  t.mock.method(settingsService, "upsertSetting", async (key, value) => {
    store.set(key, value);
  });
  t.mock.method(settingsService, "deleteSetting", async (key) => store.delete(key));
  return store;
};

const applyMain = (overrides = {}) =>
  licenseService.applyActivation({
    kind: licenseService.ACTIVATION_KINDS.main,
    licenseKey: "MAIN-LK",
    features: ["lighting"],
    quotas: { lighting: { maxDevices: 10 } },
    method: "online",
    ...overrides,
  });

test("尚未啟用：帳本不存在時回傳空授權", async (t) => {
  useMemorySettings(t);
  const state = await licenseService.getLicenseState({ bypassCache: true });
  assert.deepEqual(state.features, []);
  assert.equal(state.licenseKey, null);
});

test("舊 license_* 鍵不再被讀取（升級後需重新啟用）", async (t) => {
  useMemorySettings(t, {
    license_features: JSON.stringify(["lighting"]),
    license_license_key: "MAIN-LK",
  });
  const state = await licenseService.getLicenseState({ bypassCache: true });
  assert.deepEqual(state.features, []);
  assert.equal(state.licenseKey, null);
});

test("purgeLegacyKeys 清除舊鍵且冪等，不動帳本", async (t) => {
  const store = useMemorySettings(t, {
    license_features: "[]",
    license_quotas: "{}",
    license_entitlements: "[]",
  });
  await applyMain();
  assert.equal(await licenseStore.purgeLegacyKeys(), 3);
  assert.equal(await licenseStore.purgeLegacyKeys(), 0);
  assert.equal(store.has("license_features"), false);
  assert.ok(store.has(licenseStore.LEDGER_KEY));
});

test("applyActivation：主授權後重複套用同一張副 LK 不倍增", async (t) => {
  useMemorySettings(t);
  await applyMain();
  const ext = {
    kind: licenseService.ACTIVATION_KINDS.extension,
    licenseKey: "EXT-1",
    features: ["lighting"],
    quotas: { lighting: { maxDevices: 5 } },
    method: "online",
  };
  await licenseService.applyActivation(ext);
  const state = await licenseService.applyActivation(ext);
  assert.equal(state.quotas.lighting.maxDevices, 15);
  assert.deepEqual(state.extensionKeys, ["EXT-1"]);
});

test("副 LK 需先有主 LK", async (t) => {
  useMemorySettings(t);
  await assert.rejects(
    () =>
      licenseService.applyActivation({
        kind: licenseService.ACTIVATION_KINDS.extension,
        licenseKey: "EXT-1",
        features: ["lighting"],
        quotas: {},
        method: "online",
      }),
    (err) => err.code === C.LICENSE_MAIN_REQUIRED && err.statusCode === 409,
  );
});

test("無效配額（負數／小數／字串／超出安全整數）一律拒收，且保留原本有效授權", async (t) => {
  useMemorySettings(t);
  await applyMain();
  const before = await licenseService.getLicenseState({ bypassCache: true });

  const invalidPools = [-1, 1.5, "100", Number.MAX_SAFE_INTEGER + 1];
  for (const maxPoints of invalidPools) {
    await assert.rejects(
      () =>
        licenseService.applyActivation({
          kind: licenseService.ACTIVATION_KINDS.extension,
          licenseKey: "EXT-BAD",
          features: ["environment"],
          quotas: { points_pool: { maxPoints } },
          method: "online",
        }),
      (err) => err.code === C.LICENSE_QUOTA_INVALID && err.statusCode === 400,
    );
  }
  await assert.rejects(
    () =>
      licenseService.applyActivation({
        kind: licenseService.ACTIVATION_KINDS.extension,
        licenseKey: "EXT-BAD",
        features: ["surveillance"],
        quotas: { surveillance: { maxDevices: "4" } },
        method: "online",
      }),
    (err) => err.code === C.LICENSE_QUOTA_INVALID,
  );

  const after = await licenseService.getLicenseState({ bypassCache: true });
  assert.deepEqual(after.quotas, before.quotas);
  assert.deepEqual(after.extensionKeys, []);
});

test("純設備主 LK 加 100 點副 LK：開放副 LK 功能、池上限 100、保留設備台數", async (t) => {
  useMemorySettings(t);
  await licenseService.applyActivation({
    kind: licenseService.ACTIVATION_KINDS.main,
    licenseKey: "MAIN-DEV",
    features: ["surveillance"],
    quotas: { surveillance: { maxDevices: 4 } },
    serialNumber: "SN-1",
    deviceFingerprint: "fp-1",
    method: "online",
  });
  const state = await licenseService.applyActivation({
    kind: licenseService.ACTIVATION_KINDS.extension,
    licenseKey: "EXT-100",
    features: ["environment"],
    quotas: { points_pool: { maxPoints: 100 } },
    method: "online",
  });
  assert.deepEqual([...state.features].sort(), ["environment", "surveillance"]);
  assert.equal(state.quotas.surveillance.maxDevices, 4);
  assert.equal(state.quotas.points_pool.maxPoints, 100);
});

test("resetLicenseState 寫入空帳本", async (t) => {
  useMemorySettings(t);
  await applyMain();
  await licenseService.resetLicenseState({});
  const state = await licenseService.getLicenseState({ bypassCache: true });
  assert.deepEqual(state.features, []);
  assert.deepEqual(state.quotas, {});
  assert.equal(state.licenseKey, null);
});

test("不再提供手動啟用類型", () => {
  assert.equal(licenseService.ACTIVATION_KINDS.manual, undefined);
});

test("通用設定 API 只保護帳本 key", () => {
  assert.equal(licenseStore.isProtectedSettingKey("license_ledger"), true);
  assert.equal(licenseStore.isProtectedSettingKey("home_title"), false);
});
