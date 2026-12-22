/**
 * 授權相關 HTTP 行為：通用設定 API 隔離授權 key、GET /license 非 admin 去敏、activate 拒絕手動 features。
 *
 *   node --test tests/unit/licenseRoutesAccess.test.js
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");

const authMiddleware = require("../../src/middleware/authMiddleware");
const responseHandler = require("../../src/middleware/responseHandler");
const settingsService = require("../../src/services/platform/settingsService");
const licenseService = require("../../src/services/license/licenseService");
const licenseQuotaService = require("../../src/services/license/licenseQuotaService");
const C = require("../../src/utils/apiErrorCodes");

const startApp = async (t) => {
  // 以 header 模擬登入者；必須在載入 routes 前替換（routes 於載入時解構 middleware）
  t.mock.method(authMiddleware, "authenticate", (req, res, next) => {
    req.user = { id: 1, role: req.headers["x-test-role"] || "user", username: "tester" };
    next();
  });
  t.mock.method(authMiddleware, "requireAdmin", (req, res, next) =>
    req.user.role === "admin"
      ? next()
      : res.sendFailure({ code: C.PERMISSION_DENIED, message: "forbidden", details: null }, 403),
  );
  t.mock.method(authMiddleware, "requirePermission", () => (req, res, next) => next());
  t.mock.method(authMiddleware, "requirePlatformAdmin", (req, res, next) => next());

  const settingsRouter = require("../../src/routes/settingsRoutes");
  const licenseRouter = require("../../src/routes/licenseRoutes");

  const app = express();
  app.use(express.json());
  app.use(responseHandler);
  app.use("/api/settings", settingsRouter);
  app.use("/api/license", licenseRouter);
  app.use("/api/data-archive", require("../../src/routes/dataArchiveRoutes"));
  app.use(require("../../src/middleware/errorHandler"));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api`;

  return async (method, path, { role = "admin", body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-test-role": role },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };
};

const stubSettingsService = (t) => {
  const calls = { upsert: [], remove: [] };
  t.mock.method(settingsService, "getAllSettings", async () => [
    { key: "license_ledger", value: "{}" },
    { key: "home_title", value: "x" },
  ]);
  t.mock.method(settingsService, "getSettingByKey", async (key) => ({ key, value: "secret" }));
  t.mock.method(settingsService, "getSettingsByKeys", async (keys) =>
    Object.fromEntries(keys.map((k) => [k, "v"])),
  );
  t.mock.method(settingsService, "upsertSetting", async (key, value) => {
    calls.upsert.push(key);
    return { key, value };
  });
  t.mock.method(settingsService, "deleteSetting", async (key) => {
    calls.remove.push(key);
    return true;
  });
  return calls;
};

test("通用設定 API：授權 key 不可讀、不可寫、不可刪", async (t) => {
  const calls = stubSettingsService(t);
  const call = await startApp(t);

  const list = await call("GET", "/settings");
  assert.deepEqual(
    list.json.data.settings.map((s) => s.key),
    ["home_title"],
  );

  assert.equal((await call("GET", "/settings/license_ledger")).status, 404);
  assert.equal((await call("GET", "/settings/home_title")).status, 200);

  const batch = await call("POST", "/settings/batch", {
    body: { keys: ["license_ledger", "home_title"] },
  });
  assert.deepEqual(Object.keys(batch.json.data.settings), ["home_title"]);

  const put = await call("PUT", "/settings/license_ledger", { body: { value: "{}" } });
  assert.equal(put.status, 403);
  assert.equal(put.json.error?.code ?? put.json.code, C.PERMISSION_DENIED);

  assert.equal((await call("DELETE", "/settings/license_ledger")).status, 403);
  assert.deepEqual(calls.upsert, []);
  assert.deepEqual(calls.remove, []);

  assert.equal((await call("PUT", "/settings/home_title", { body: { value: "y" } })).status, 200);
  assert.deepEqual(calls.upsert, ["home_title"]);
});

const stubLicense = (t) => {
  t.mock.method(licenseService, "getLicenseState", async () => ({
    features: ["lighting"],
    quotas: { surveillance: { maxDevices: 5 }, lighting: { maxDevices: 9 }, points_pool: { maxPoints: 100 } },
    expired: false,
    serialNumber: "SN-1",
    licenseKey: "MAIN-LK",
    activationMethod: "online",
    deviceFingerprint: "fp-1",
    extensionKeys: ["EXT-1"],
    licenseEntitlements: [
      { licenseKey: "MAIN-LK", role: "main", features: ["lighting"], quotas: {} },
      { licenseKey: "EXT-1", role: "extension", features: [], quotas: {} },
    ],
  }));
  t.mock.method(licenseQuotaService, "getUsageSummary", async () => ({
    usage: {},
    poolUsedPoints: 4,
  }));
};

test("GET /license：非 admin 去敏、admin 完整；兩者都有 limits", async (t) => {
  stubLicense(t);
  const call = await startApp(t);

  const user = (await call("GET", "/license", { role: "user" })).json.data;
  assert.equal(user.canActivate, false);
  assert.deepEqual(user.features, ["lighting"]);
  assert.equal(user.serialNumber, null);
  assert.equal(user.licenseKey, null);
  assert.equal(user.deviceFingerprint, null);
  assert.deepEqual(user.extensionKeys, []);
  assert.deepEqual(
    user.licenseEntitlements.map((e) => e.licenseKey),
    [null, null],
  );
  assert.equal(user.limits.surveillance.maxDevices, 5);
  assert.deepEqual(user.limits.surveillance, { maxDevices: 5 });
  // 池內模組沒有個別上限；上限看 pointPool
  assert.equal(user.limits.lighting.maxDevices, null);
  assert.deepEqual(user.pointPool, { maxPoints: 100, usedPoints: 4 });
  assert.equal(user.quotaUnits.lighting, "pool");
  assert.equal(user.quotaUnits.elevator, "elevator");
  assert.equal(user.limits.multimedia.maxDevices, 0);

  const admin = (await call("GET", "/license", { role: "admin" })).json.data;
  assert.equal(admin.canActivate, true);
  assert.equal(admin.licenseKey, "MAIN-LK");
  assert.equal(admin.serialNumber, "SN-1");
  assert.deepEqual(admin.extensionKeys, ["EXT-1"]);
});

test("設定封存清單與還原查詢都排除授權帳本", async (t) => {
  const db = require("../../src/database/db");
  t.mock.method(db, "query", async (sql, params) => {
    assert.match(sql, /t\.key <> \?/);
    assert.deepEqual(params, [null, null, "license_ledger"]);
    return [{ id: 8, label: "home_title" }];
  });
  t.mock.method(db, "transaction", (work) => work(async (sql, params) => {
    assert.match(sql, /key <> \? FOR UPDATE/);
    assert.deepEqual(params, [10, "license_ledger"]);
    return [];
  }));
  const call = await startApp(t);
  const list = await call("GET", "/data-archive/system_settings");
  assert.deepEqual(list.json.data.items, [{ id: 8, label: "home_title" }]);
  const result = await call("POST", "/data-archive/system_settings/10/restore", {
    body: { reason: "test" },
  });
  assert.equal(result.status, 404);
});

test("POST /license/activate：不再接受手動 features", async (t) => {
  stubLicense(t);
  const applied = [];
  t.mock.method(licenseService, "applyActivation", async (opts) => {
    applied.push(opts);
  });
  const call = await startApp(t);

  const res = await call("POST", "/license/activate", { body: { features: ["lighting"] } });
  assert.equal(res.status, 400);
  assert.equal(applied.length, 0);

  const nonAdmin = await call("POST", "/license/activate", {
    role: "user",
    body: { licenseKey: "X" },
  });
  assert.equal(nonAdmin.status, 403);
});

const config = require("../../src/config");
const licenseRuntimeService = require("../../src/services/license/licenseRuntimeService");
const { signLicensePayload } = require("../../src/utils/licenseSign");

test("背景授權協調依序執行，失敗後自動重試最新狀態", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hub = require("../../src/services/isapi/isapiSubscribeHub");
  let releaseFirst;
  let signalFirst;
  const firstReached = new Promise((resolve) => { signalFirst = resolve; });
  const held = new Promise((resolve) => { releaseFirst = resolve; });
  let ledgerVersion = "first";
  const reads = [];
  t.mock.method(licenseService, "getEffectiveLicensedFeatures", async () => {
    reads.push(ledgerVersion);
    return [];
  });
  t.mock.method(hub, "reconcile", async () => {
    if (reads.length === 1) {
      signalFirst();
      await held;
    }
    throw new Error("test coordination stop");
  });

  const first = licenseRuntimeService.reconcileBackgroundServices();
  const firstResult = assert.rejects(first, /test coordination stop/);
  await Promise.race([first, firstReached]);
  ledgerVersion = "latest";
  const second = licenseRuntimeService.reconcileBackgroundServices();
  const secondResult = assert.rejects(second, /test coordination stop/);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(reads, ["first"]);
  } finally {
    releaseFirst();
    await Promise.all([firstResult, secondResult]);
  }
  assert.deepEqual(reads, ["first", "latest"]);
  assert.equal(licenseRuntimeService.getRuntimeSync(), "pending");
  ledgerVersion = "retry";
  t.mock.timers.tick(5_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, ["first", "latest", "retry"]);
});

const signedFile = (fields) => {
  const body = { product: "BA-system", features: ["lighting"], quotas: {}, ...fields };
  return { ...body, signature: signLicensePayload(body, config.license.signSecret) };
};

const stubOfflineImport = (t, state) => {
  const store = require("../../src/services/license/licenseStore");
  let ledger = { grants: state.licenseKey ? [{ role: "main", ...state }] : [], meta: state };
  t.mock.method(store, "loadLedger", async () => ledger);
  t.mock.method(store, "saveLedger", async (next) => { ledger = next; return next; });
  t.mock.method(licenseQuotaService, "getUsageSummary", async () => ({ usage: {}, poolUsedPoints: 0 }));
  t.mock.method(licenseRuntimeService, "requestBackgroundReconcile", () => {});
  const applied = [];
  const applyActivation = licenseService.applyActivation;
  t.mock.method(licenseService, "applyActivation", async (opts) => {
    const result = await applyActivation(opts);
    applied.push(opts);
    return result;
  });
  const prevSecret = config.license.signSecret;
  config.license.signSecret = "test-secret";
  t.after(() => {
    config.license.signSecret = prevSecret;
  });
  return applied;
};

const mainState = {
  features: ["lighting"],
  quotas: {},
  expired: false,
  serialNumber: "SN-1",
  licenseKey: "MAIN-LK",
  activationMethod: "offline",
  deviceFingerprint: "fp-main-0001",
  extensionKeys: [],
  licenseEntitlements: [],
};

test("offline-import：缺少 isExtension 時拒絕", async (t) => {
  const applied = stubOfflineImport(t, mainState);
  const call = await startApp(t);
  const response = await call("POST", "/license/offline-import", {
    body: signedFile({ licenseKey: "EXT-1", parentLicenseKey: "MAIN-LK", deviceFingerprint: "fp-main-0001" }),
  });
  assert.equal(response.status, 400);
  assert.equal(applied.length, 0);
});

test("offline-import：缺 deviceFingerprint → 400；主 LK 指紋不符本機 → 403", async (t) => {
  const applied = stubOfflineImport(t, { ...mainState, licenseKey: null });
  const call = await startApp(t);

  const missing = await call("POST", "/license/offline-import", {
    body: signedFile({ licenseKey: "MAIN-LK", isExtension: false }),
  });
  assert.equal(missing.status, 400);

  const mismatch = await call("POST", "/license/offline-import", {
    body: signedFile({ licenseKey: "MAIN-LK", isExtension: false, deviceFingerprint: "other-machine" }),
  });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.json.error?.code ?? mismatch.json.code, C.OFFLINE_LICENSE_DEVICE_MISMATCH);
  assert.equal(applied.length, 0);
});

test("offline-import：副 LK 需先有主 LK（409）；指紋須等於帳本主 LK 指紋", async (t) => {
  const noMain = stubOfflineImport(t, { ...mainState, licenseKey: null, deviceFingerprint: null });
  const callNoMain = await startApp(t);
  const rejected = await callNoMain("POST", "/license/offline-import", {
    body: signedFile({ licenseKey: "EXT-1", isExtension: true, parentLicenseKey: "MAIN-LK", deviceFingerprint: "fp-main-0001" }),
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.json.error?.code ?? rejected.json.code, C.LICENSE_MAIN_REQUIRED);
  assert.equal(noMain.length, 0);
});

test("offline-import：副 LK 指紋與帳本主 LK 一致時放行，不符則 403", async (t) => {
  const applied = stubOfflineImport(t, mainState);
  const call = await startApp(t);

  const bad = await call("POST", "/license/offline-import", {
    body: signedFile({ licenseKey: "EXT-1", isExtension: true, parentLicenseKey: "MAIN-LK", deviceFingerprint: "someone-else" }),
  });
  assert.equal(bad.status, 403);
  assert.equal(applied.length, 0);

  const ok = await call("POST", "/license/offline-import", {
    body: signedFile({ licenseKey: "EXT-1", isExtension: true, parentLicenseKey: "MAIN-LK", deviceFingerprint: "fp-main-0001" }),
  });
  assert.equal(ok.status, 200);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].kind, "extension");
  assert.equal(applied[0].deviceFingerprint, "fp-main-0001");
});

test("offline-import：副 LK 的 parentLicenseKey 與本地主 LK 不符 → 409 LICENSE_PARENT_MISMATCH；相符放行", async (t) => {
  const applied = stubOfflineImport(t, mainState);
  const call = await startApp(t);

  const mismatch = await call("POST", "/license/offline-import", {
    body: signedFile({
      licenseKey: "EXT-1",
      isExtension: true,
      parentLicenseKey: "OTHER-MAIN",
      deviceFingerprint: "fp-main-0001",
    }),
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.error?.code ?? mismatch.json.code, C.LICENSE_PARENT_MISMATCH);
  assert.equal(applied.length, 0);

  const ok = await call("POST", "/license/offline-import", {
    body: signedFile({
      licenseKey: "EXT-1",
      isExtension: true,
      parentLicenseKey: "MAIN-LK",
      deviceFingerprint: "fp-main-0001",
    }),
  });
  assert.equal(ok.status, 200);
  assert.equal(applied.length, 1);
});

test("帳本已提交時，即使背景套用待重試也回成功", async (t) => {
  const applied = stubOfflineImport(t, mainState);
  t.mock.method(licenseRuntimeService, "getRuntimeSync", () => "pending");
  const scheduled = [];
  t.mock.method(licenseRuntimeService, "requestBackgroundReconcile", (reason) => {
    assert.equal(applied.length, 1);
    scheduled.push(reason);
  });
  const call = await startApp(t);
  const result = await call("POST", "/license/offline-import", {
    body: signedFile({
      licenseKey: "EXT-1",
      isExtension: true,
      parentLicenseKey: "MAIN-LK",
      deviceFingerprint: "fp-main-0001",
    }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.data.runtimeSync, "pending");
  assert.deepEqual(result.json.data.extensionKeys, ["EXT-1"]);
  assert.deepEqual(scheduled, ["license_offline_import"]);
});

test("用量讀取失敗時在線上簽發及帳本寫入前回報", async (t) => {
  const applied = stubOfflineImport(t, mainState);
  const platform = require("../../src/services/license/licensePlatformService");
  const remote = t.mock.method(platform, "activateOnline", async () => assert.fail("平台不應收到請求"));
  t.mock.method(licenseQuotaService, "getUsageSummary", async () => { throw new Error("usage unavailable"); });
  const call = await startApp(t);
  const result = await call("POST", "/license/activate", { body: { licenseKey: "ANOTHER-LK" } });
  assert.equal(result.status, 500);
  assert.equal(remote.mock.callCount(), 0);
  assert.equal(applied.length, 0);
});

test("平台成功後只重試本機，提交回覆遺失也不重複加點", async (t) => {
  stubOfflineImport(t, mainState);
  const store = require("../../src/services/license/licenseStore");
  const platform = require("../../src/services/license/licensePlatformService");
  const { createApiError } = require("../../src/utils/apiErrors");
  const save = store.saveLedger;
  let saves = 0;
  t.mock.method(store, "saveLedger", async (ledger) => {
    const result = await save(ledger);
    if (++saves === 1) throw createApiError(C.SETTINGS_UPSERT_FAILED, "commit acknowledgement lost");
    return result;
  });
  const activate = t.mock.method(platform, "activateOnline", async () => ({
    isExtension: true,
    parentLicenseKey: "MAIN-LK",
    features: [],
    quotas: { points_pool: { maxPoints: 25 } },
  }));
  const call = await startApp(t);
  const result = await call("POST", "/license/activate", { body: { licenseKey: "EXT-POINTS" } });
  assert.equal(result.status, 200);
  assert.equal(result.json.data.pointPool.maxPoints, 25);
  assert.deepEqual(result.json.data.extensionKeys, ["EXT-POINTS"]);
  assert.equal(activate.mock.callCount(), 1);
  assert.equal(saves, 2);
});

test("平台成功但本機仍存取失敗時回報提交未確認", async (t) => {
  stubOfflineImport(t, mainState);
  const store = require("../../src/services/license/licenseStore");
  const platform = require("../../src/services/license/licensePlatformService");
  const { createApiError } = require("../../src/utils/apiErrors");
  const save = t.mock.method(store, "saveLedger", async () => {
    throw createApiError(C.SETTINGS_UPSERT_FAILED, "DB unavailable");
  });
  const activate = t.mock.method(platform, "activateOnline", async () => ({
    isExtension: true,
    parentLicenseKey: "MAIN-LK",
    features: [],
    quotas: { points_pool: { maxPoints: 25 } },
  }));
  const call = await startApp(t);
  const result = await call("POST", "/license/activate", { body: { licenseKey: "EXT-POINTS" } });
  assert.equal(result.status, 503);
  assert.equal(result.json.error.code, C.LICENSE_LOCAL_COMMIT_FAILED);
  assert.equal(activate.mock.callCount(), 1);
  assert.equal(save.mock.callCount(), 2);
});

test("POST /license/activate：核對父 LK 並接受只追加點數", async (t) => {
  stubOfflineImport(t, mainState);
  const platform = require("../../src/services/license/licensePlatformService");
  let parentLicenseKey = "OTHER-MAIN";
  t.mock.method(platform, "activateOnline", async () => ({
    isExtension: true,
    parentLicenseKey,
    features: [],
    quotas: { points_pool: { maxPoints: 25 } },
  }));
  const call = await startApp(t);
  const payload = { body: { licenseKey: "EXT-POINTS" } };
  assert.equal((await call("POST", "/license/activate", payload)).status, 409);
  parentLicenseKey = "MAIN-LK";
  const accepted = await call("POST", "/license/activate", payload);
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.json.data.features, ["lighting"]);
  assert.equal(accepted.json.data.pointPool.maxPoints, 25);
  assert.equal(accepted.json.data.deviceFingerprint, mainState.deviceFingerprint);
});

test("平台回傳無效 JSON 結構時使用授權契約錯誤碼", async (t) => {
  const axios = require("axios");
  let data;
  t.mock.method(axios, "create", () => ({ post: async () => ({ data }) }));
  const savedConfig = config.license.platformApiBaseUrl;
  config.license.platformApiBaseUrl = "http://127.0.0.1";
  t.after(() => { config.license.platformApiBaseUrl = savedConfig; });
  const platform = require("../../src/services/license/licensePlatformService");
  for (const invalid of [null, "<html>", { success: true, result: [] },
    { success: true, result: { features: [], isExtension: "false" } }]) {
    data = invalid;
    await assert.rejects(() => platform.activateOnline({
      licenseKey: "TEST-LK",
      deviceFingerprint: "TEST-DEVICE",
    }), { code: C.LICENSE_PLATFORM_INVALID_RESPONSE, statusCode: 502 });
  }
});

test("平台明示主 LK 時，省略序號仍按主 LK 啟用", async (t) => {
  const applied = stubOfflineImport(t, mainState);
  const platform = require("../../src/services/license/licensePlatformService");
  t.mock.method(platform, "activateOnline", async () => ({
    isExtension: false,
    licenseKey: "NEW-MAIN",
    features: ["lighting"],
  }));
  const call = await startApp(t);
  const result = await call("POST", "/license/activate", { body: { licenseKey: "NEW-MAIN" } });
  assert.equal(result.status, 200);
  assert.equal(applied[0].kind, "main");
  assert.equal(result.json.data.licenseKey, "NEW-MAIN");
});

test("POST /license/activate：回應無序號視為副 LK，即使本地尚無主 LK（交由 applyActivation 回 409）", async (t) => {
  const state = { ...mainState, licenseKey: null, deviceFingerprint: null };
  const applied = stubOfflineImport(t, state);
  const licensePlatformService = require("../../src/services/license/licensePlatformService");
  t.mock.method(licensePlatformService, "activateOnline", async () => ({
    licenseKey: "TEST-ADD-ON-LK",
    features: ["environment"],
    quotas: { points_pool: { maxPoints: 100 } },
    deviceFingerprint: "fp-main-0001",
  }));
  const call = await startApp(t);

  const res = await call("POST", "/license/activate", { body: { licenseKey: "TEST-ADD-ON-LK" } });
  assert.equal(res.status, 409);
  assert.equal(res.json.error.code, C.LICENSE_MAIN_REQUIRED);
  assert.equal(applied.length, 0);

  applied.length = 0;
  t.mock.method(licensePlatformService, "activateOnline", async () => ({
    serialNumber: "SN-TEST-MAIN",
    licenseKey: "TEST-MAIN-LK",
    features: ["surveillance"],
    quotas: { surveillance: { maxDevices: 4 } },
    deviceFingerprint: "fp-main-0001",
  }));
  const main = await call("POST", "/license/activate", { body: { licenseKey: "TEST-MAIN-LK" } });
  assert.equal(main.status, 200);
  assert.equal(applied[0].kind, "main");
});
