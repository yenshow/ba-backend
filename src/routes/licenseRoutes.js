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
 * 授權狀態對外格式。非 admin 只拿得到模組判斷所需欄位，
 * LK／序號／指紋一律去敏（前端模組判斷只用 features；授權頁僅 admin 使用）。
 */
const toLicenseApiPayload = async (license, { includeSecrets = true } = {}) => {
  const featureKeys = licenseService.getActiveFeatureKeys();
  const entitlements = license.licenseEntitlements ?? [];
  const openAll = license.activationMethod === "open_all";
  const { usage, poolUsedPoints } = await licenseQuotaService.getUsageSummary(featureKeys);
  return {
    features: license.features || [],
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

const sendLicenseMutationSuccess = async (res, license, reason) => {
  await licenseRuntimeService.reconcileBackgroundServices({
    reason,
    licensedFeatures: license.features,
  });
  return res.sendSuccess({
    ...(await toLicenseApiPayload(license)),
    canActivate: true,
  });
};

const isBlank = (value) =>
  value == null || (typeof value === "string" && !value.trim());

/**
 * 線上啟用的主／副 LK 判斷：平台回應無序號（副 LK 無 SN）或明示 isExtension 即為副 LK。
 * 與本地是否已有主 LK 無關：本地尚無主 LK 時，由 applyActivation 回 409 LICENSE_MAIN_REQUIRED。
 */
const resolveOnlineKind = (result) =>
  result.isExtension === true || isBlank(result.serialNumber)
    ? ACTIVATION_KINDS.extension
    : ACTIVATION_KINDS.main;

/** 離線匯入的主／副 LK 判斷：以 isExtension 為準；舊檔無此欄位時 refreshedAt != null 視為追加（相容） */
const resolveOfflineKind = (payload) => {
  if (payload.isExtension === true) return ACTIVATION_KINDS.extension;
  if (payload.isExtension === false) return ACTIVATION_KINDS.main;
  return payload.refreshedAt != null
    ? ACTIVATION_KINDS.extension
    : ACTIVATION_KINDS.main;
};

const describeActor = (req) => `by user:${req.user?.id ?? "unknown"}`;

/** GET /api/license 需認證；回傳本地授權狀態 */
router.get(
  "/",
  authenticate,
  asyncHandler(async (req, res) => {
    const license = await licenseService.getLicenseState();
    const canActivate = req.user?.role === "admin";

    res.sendSuccess({
      ...(await toLicenseApiPayload(license, { includeSecrets: canActivate })),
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

    const deviceFingerprint = getDeviceFingerprint();
    const result = await licensePlatformService.activateOnline({
      licenseKey: trimmedKey,
      deviceFingerprint,
    });

    const kind = resolveOnlineKind(result);
    const isExtension = kind === ACTIVATION_KINDS.extension;

    const license = await licenseService.applyActivation({
      kind,
      licenseKey: isExtension ? trimmedKey : (result.licenseKey ?? trimmedKey),
      features: result.features,
      quotas: result.quotas || {},
      serialNumber: result.serialNumber ?? null,
      deviceFingerprint: isExtension
        ? result.deviceFingerprint
        : (result.deviceFingerprint ?? deviceFingerprint),
      method: "online",
      description: `授權啟用（online ${isExtension ? "副LK" : "主LK"}, ${describeActor(req)}）`,
    });

    return sendLicenseMutationSuccess(
      res,
      license,
      isExtension ? "license_activate_extension" : "license_activate_main",
    );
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
    const next = await licenseService.resetLicenseState({
      description: `授權重置（${describeActor(req)}）`,
    });

    return sendLicenseMutationSuccess(res, next, "license_reset");
  }),
);

/**
 * POST /api/license/offline-import（需 admin）
 * body = 離線回應檔完整 JSON（含 signature）
 * - 以 isExtension 區分主／副（無 isExtension 時 fallback：refreshedAt == null 視為首次）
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

    if (!Array.isArray(payload?.features) || payload.features.length === 0) {
      return sendInvalidPayload(res, "離線授權檔缺少 features");
    }

    const kind = resolveOfflineKind(payload);
    const isExtension = kind === ACTIVATION_KINDS.extension;
    const activatedKey = trimLicenseKey(payload.licenseKey);
    if (isExtension && !activatedKey) {
      return sendInvalidPayload(res, "離線授權檔缺少 licenseKey");
    }

    // 檢查順序（驗簽之後）：主 LK 前置 → parentLicenseKey 核對 → 指紋 → 配額（applyActivation）
    let expectedFingerprint = getDeviceFingerprint();
    if (isExtension) {
      const current = await licenseService.getLicenseState({ bypassCache: true });
      if (!current.licenseKey) {
        return res.sendFailure(
          {
            code: C.LICENSE_MAIN_REQUIRED,
            message: "尚未啟用主 License Key，無法追加副 License Key",
            details: null,
          },
          409,
        );
      }
      const parentKey = trimLicenseKey(payload.parentLicenseKey);
      if (parentKey && parentKey !== current.licenseKey) {
        return res.sendFailure(
          {
            code: C.LICENSE_PARENT_MISMATCH,
            message: "副 License Key 所屬主 License Key 與本機已啟用的主 License Key 不符",
            details: null,
          },
          409,
        );
      }
      // 副 LK 平台以主 LK 指紋簽發，須與帳本中主 LK 的指紋一致
      expectedFingerprint = current.deviceFingerprint;
    }

    // 主 LK 須為本機指紋
    const fileFingerprint = trimLicenseKey(payload.deviceFingerprint);
    if (!fileFingerprint) {
      return sendInvalidPayload(res, "離線授權檔缺少 deviceFingerprint");
    }
    if (fileFingerprint !== expectedFingerprint) {
      return res.sendFailure(
        {
          code: C.OFFLINE_LICENSE_DEVICE_MISMATCH,
          message: "離線授權檔的設備指紋與本機不符，請重新產生申請檔",
          details: {
            expected: String(expectedFingerprint ?? "").slice(0, 8),
            actual: fileFingerprint.slice(0, 8),
          },
        },
        403,
      );
    }

    const license = await licenseService.applyActivation({
      kind,
      licenseKey: activatedKey,
      features: payload.features,
      quotas: payload.quotas || {},
      serialNumber: payload.serialNumber ?? null,
      deviceFingerprint: fileFingerprint,
      method: "offline",
      description: `授權匯入（offline ${isExtension ? "追加" : "首次"}, ${describeActor(req)}）`,
    });

    return sendLicenseMutationSuccess(
      res,
      license,
      isExtension ? "license_offline_import_extension" : "license_offline_import_main",
    );
  }),
);

module.exports = router;
