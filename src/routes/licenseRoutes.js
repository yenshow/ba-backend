const crypto = require("crypto");
const os = require("os");
const express = require("express");
const router = express.Router();

const licenseService = require("../services/license/licenseService");
const licensePlatformService = require("../services/license/licensePlatformService");
const licenseQuotaService = require("../services/license/licenseQuotaService");
const licenseRuntimeService = require("../services/license/licenseRuntimeService");
const {
  buildQuotaUnitMap,
  buildLimitMap,
  resolvePoolLimit,
} = require("../constants/licenseQuotaCatalog");
const { authenticate, requireAdmin, requirePlatformAdmin } = require("../middleware/authMiddleware");
const asyncHandler = require("../utils/asyncHandler");
const { verifyLicensePayload } = require("../utils/licenseSign");
const config = require("../config");
const C = require("../utils/apiErrorCodes");

const { ACTIVATION_KINDS } = licenseService;

/**
 * 授權狀態對外格式。非 admin 的 LK、序號與指紋以空值呈現。
 */
const toLicenseApiPayload = (license, { usage, poolUsedPoints }, includeSecrets = true) => {
  const featureKeys = licenseService.getActiveFeatureKeys();
  const entitlements = license.licenseEntitlements ?? [];
  const openAll = license.activationMethod === "open_all";
  return {
    features: license.features || [],
    runtimeSync: licenseRuntimeService.getRuntimeSync(),
    quotas: license.quotas || {},
    quotaUnits: buildQuotaUnitMap(featureKeys),
    // open_all 略過額度檢查：全部視為不限
    limits: openAll
      ? Object.fromEntries(
          featureKeys.map((key) => [key, { maxDevices: null }]),
        )
      : buildLimitMap(license.quotas, featureKeys),
    // 共用點數池：maxPoints＝null 表示不限（含 open_all）
    pointPool: {
      maxPoints: openAll ? null : resolvePoolLimit(license.quotas),
      usedPoints: poolUsedPoints,
    },
    usage,
    expired: license.expired,
    serialNumber: includeSecrets ? (license.serialNumber ?? null) : null,
    licenseKey: includeSecrets ? (license.licenseKey ?? null) : null,
    activationMethod: license.activationMethod ?? null,
    deviceFingerprint: includeSecrets ? (license.deviceFingerprint ?? null) : null,
    extensionKeys: includeSecrets ? (license.extensionKeys ?? []) : [],
    licenseEntitlements: includeSecrets
      ? entitlements
      : entitlements.map((e) => ({ ...e, licenseKey: null })),
  };
};

const trimLicenseKey = (raw) => {
  if (raw == null || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed || null;
};

const sendInvalidPayload = (res, message) =>
  res.sendFailure(
    { code: C.INVALID_LICENSE_PAYLOAD, message, details: null },
    400,
  );

const sendInvalidLicenseKey = (res) => sendInvalidPayload(res, "請提供 licenseKey");

const getUsageSummary = () => licenseQuotaService.getUsageSummary(licenseService.getActiveFeatureKeys());

const commitLicenseMutation = async (res, mutate, reason) => {
  // 用量讀取可能失敗，先完成它再提交帳本。
  const usageSummary = await getUsageSummary();
  const license = await mutate();
  licenseRuntimeService.requestBackgroundReconcile(reason);
  return res.sendSuccess({
    ...toLicenseApiPayload(license, usageSummary),
    canActivate: true,
  });
};

/** 優先使用平台明示的主副類型，平台省略時以序號判斷。 */
const resolveOnlineKind = ({ isExtension, serialNumber }) =>
  (isExtension ?? !trimLicenseKey(serialNumber))
    ? ACTIVATION_KINDS.extension
    : ACTIVATION_KINDS.main;

const describeActor = (req) => `by user:${req.user?.id ?? "unknown"}`;

/** GET /api/license 需認證；回傳本地授權狀態 */
router.get(
  "/",
  authenticate,
  asyncHandler(async (req, res) => {
    const license = await licenseService.getLicenseState();
    const canActivate = req.user?.role === "admin";

    res.sendSuccess({
      ...toLicenseApiPayload(license, await getUsageSummary(), canActivate),
      canActivate,
    });
  }),
);

/**
 * 產生設備指紋（hostname + 第一個非內部 MAC 的 hash），供線上／離線與平台比對一致
 */
const getDeviceFingerprint = () => {
  const hostname = os.hostname() || "unknown";
  let mac = "";
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === "IPv4" && !iface.internal && iface.mac) {
        mac = (iface.mac || "").replace(/:/g, "").toLowerCase();
        if (mac && mac !== "000000000000") break;
      }
    }
    if (mac) break;
  }
  const raw = `${hostname}:${mac || "nomac"}`;
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
};

/**
 * POST /api/license/activate（需 admin）
 * 線上模式：{ licenseKey } → 後端產生 deviceFingerprint → 呼叫授權平台 /activate → 寫入帳本
 * （已移除手動寫入 features；開發／測試請用 LICENSE_OPEN_ALL_FEATURES）
 */
router.post(
  "/activate",
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const trimmedKey = trimLicenseKey(req.body?.licenseKey);
    if (!trimmedKey) {
      return sendInvalidLicenseKey(res);
    }

    return commitLicenseMutation(res, async () => {
      const deviceFingerprint = getDeviceFingerprint();
      const result = await licensePlatformService.activateOnline({
        licenseKey: trimmedKey,
        deviceFingerprint,
      });

      const kind = resolveOnlineKind(result);
      const isExtension = kind === ACTIVATION_KINDS.extension;

      return licenseService.applyActivation({
        kind,
        licenseKey: isExtension ? trimmedKey : (result.licenseKey ?? trimmedKey),
        parentLicenseKey: result.parentLicenseKey,
        features: result.features,
        quotas: result.quotas || {},
        serialNumber: result.serialNumber ?? null,
        deviceFingerprint: isExtension ? undefined : (result.deviceFingerprint ?? deviceFingerprint),
        method: "online",
        description: `授權啟用（online ${isExtension ? "副LK" : "主LK"}, ${describeActor(req)}）`,
      });
    }, "license_activate");
  }),
);

/**
 * POST /api/license/offline-request-file（需 admin）
 * body: { licenseKey }
 * 回傳 { requestFileBase64 } — Base64(JSON.stringify([licenseKey, deviceFingerprint]))
 */
router.post(
  "/offline-request-file",
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const trimmedKey = trimLicenseKey(req.body?.licenseKey);
    if (!trimmedKey) {
      return sendInvalidLicenseKey(res);
    }

    const deviceFingerprint = getDeviceFingerprint();
    const json = JSON.stringify([trimmedKey, deviceFingerprint]);
    const requestFileBase64 = Buffer.from(json, "utf8").toString("base64");

    return res.sendSuccess({ requestFileBase64 });
  }),
);

/**
 * POST /api/license/reset（需 platform admin，username=admin）
 */
router.post(
  "/reset",
  authenticate,
  requirePlatformAdmin,
  asyncHandler(async (req, res) => {
    return commitLicenseMutation(res, () => licenseService.resetLicenseState({
      description: `授權重置（${describeActor(req)}）`,
    }), "license_reset");
  }),
);

/**
 * POST /api/license/offline-import（需 admin）
 * body = 離線回應檔完整 JSON（含 signature）
 * - isExtension 明確指定主／副授權
 */
router.post(
  "/offline-import",
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const payload = req.body;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return sendInvalidPayload(res, "離線授權檔格式不正確");
    }

    const secret = config.license?.signSecret;
    if (!secret) {
      return res.sendFailure(
        {
          code: C.LICENSE_SIGN_SECRET_MISSING,
          message: "未設定 LICENSE_SIGN_SECRET，無法驗簽離線授權檔",
          details: null,
        },
        500,
      );
    }

    const verified = verifyLicensePayload(payload, secret);
    if (!verified.ok) {
      return res.sendFailure(
        {
          code: C.INVALID_OFFLINE_LICENSE_SIGNATURE,
          message: "離線授權檔驗簽失敗",
          details: verified.reason,
        },
        403,
      );
    }

    const product = payload?.product;
    if (product && product !== "BA-system") {
      return res.sendFailure(
        {
          code: C.INVALID_LICENSE_PRODUCT,
          message: "授權產品不匹配",
          details: null,
        },
        400,
      );
    }

    if (typeof payload.isExtension !== "boolean") {
      return sendInvalidPayload(res, "離線授權檔須提供 isExtension");
    }
    const isExtension = payload.isExtension;
    const kind = isExtension ? ACTIVATION_KINDS.extension : ACTIVATION_KINDS.main;
    return commitLicenseMutation(res, () => licenseService.applyActivation({
      kind,
      licenseKey: payload.licenseKey,
      parentLicenseKey: payload.parentLicenseKey,
      features: payload.features,
      quotas: payload.quotas || {},
      serialNumber: payload.serialNumber ?? null,
      deviceFingerprint: payload.deviceFingerprint,
      localFingerprint: isExtension ? undefined : getDeviceFingerprint(),
      method: "offline",
      description: `授權匯入（offline ${isExtension ? "追加" : "首次"}, ${describeActor(req)}）`,
    }), "license_offline_import");
  }),
);

module.exports = router;
