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

  const settingsRouter = require("../../src/routes/settingsRoutes");
  const licenseRouter = require("../../src/routes/licenseRoutes");

  const app = express();
  app.use(express.json());
  app.use(responseHandler);
  app.use("/api/settings", settingsRouter);
  app.use("/api/license", licenseRouter);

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

const signedFile = (fields) => {
  const body = { product: "BA-system", features: ["lighting"], quotas: {}, ...fields };
  return { ...body, signature: signLicensePayload(body, config.license.signSecret) };
};

const stubOfflineImport = (t, state) => {
  t.mock.method(licenseService, "getLicenseState", async () => state);
  t.mock.method(licenseQuotaService, "getUsageSummary", async () => ({ usage: {}, poolUsedPoints: 0 }));
  t.mock.method(licenseRuntimeService, "reconcileBackgroundServices", async () => {});
  const applied = [];
  t.mock.method(licenseService, "applyActivation", async (opts) => {
    applied.push(opts);
    return state;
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
    body: signedFile({ licenseKey: "EXT-1", isExtension: true, deviceFingerprint: "fp-main-0001" }),
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.json.error?.code ?? rejected.json.code, C.LICENSE_MAIN_REQUIRED);
  assert.equal(noMain.length, 0);
});

test("offline-import：副 LK 指紋與帳本主 LK 一致時放行，不符則 403", async (t) => {
  const applied = stubOfflineImport(t, mainState);
  const call = await startApp(t);

  const bad = await call("POST", "/license/offline-import", {
    body: signedFile({ licenseKey: "EXT-1", isExtension: true, deviceFingerprint: "someone-else" }),
  });
  assert.equal(bad.status, 403);
  assert.equal(applied.length, 0);

  const ok = await call("POST", "/license/offline-import", {
    body: signedFile({ licenseKey: "EXT-1", isExtension: true, deviceFingerprint: "fp-main-0001" }),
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
  assert.equal(res.status, 200);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].kind, "extension");
  assert.equal(applied[0].licenseKey, "TEST-ADD-ON-LK");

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
