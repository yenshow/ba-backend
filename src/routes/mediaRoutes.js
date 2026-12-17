const express = require("express");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { authenticate } = require("../middleware/authMiddleware");
const { disableHttpCache } = require("../middleware/common");
const { hasPermissionCode } = require("../access/permissionService");
const deviceService = require("../services/devices/deviceService");
const nvrStreamService = require("../services/devices/nvrStreamService");
const licenseQuotaService = require("../services/license/licenseQuotaService");
const licenseService = require("../services/license/licenseService");
const db = require("../database/db");
const C = require("../utils/apiErrorCodes");
const asyncHandler = require("../utils/asyncHandler");
const { resolveCameraRtspUrl } = require("../utils/cameraRtsp");

const router = express.Router();
const signingKey = crypto.randomBytes(32);
const audience = "ba-mediamtx-whep";
const STREAM_PATH = /^(?:device-([1-9]\d*)(-thermal)?|nvr-([1-9]\d*)-(?:ch-[1-9]\d*|pb-([a-f0-9]{16})))$/;
const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const deny = (res, message) => res.sendError(C.PERMISSION_DENIED, message);

router.post("/whep-token", disableHttpCache, authenticate, asyncHandler(async (req, res) => {
  const path = typeof req.body?.path === "string" ? req.body.path : "";
  const stream = path.length <= 80 && STREAM_PATH.exec(path);
  const deviceId = stream ? Number(stream[1] || stream[3]) : NaN;
  if (!Number.isSafeInteger(deviceId)) {
    return res.sendError(C.BAD_REQUEST, "無效的影像串流路徑");
  }

  const [, cameraId, thermal, nvrId, playbackId] = stream;
  const codes = req.user.permissions;
  const permissions = playbackId
    ? ["system.video_surveillance.playback", "system.alert_log.playback"]
    : ["system.video_surveillance.stream.control"];
  if (!permissions.some((code) => hasPermissionCode(codes, code))) {
    return deny(res, "沒有此影像串流權限");
  }

  const { device } = await deviceService.getDeviceById(deviceId);
  if (device.type_code !== "camera" || (nvrId && device.config?.is_nvr !== true)) {
    return deny(res, "沒有此影像串流權限");
  }

  if (cameraId) {
    if (!resolveCameraRtspUrl(device.config, thermal ? "thermal" : "visible")) {
      return deny(res, "設備尚未設定影像串流");
    }
    await licenseQuotaService.assertCameraStreamLicensed(device);
  } else {
    if (!(await licenseService.isRuntimeFeatureLicensed("surveillance"))) {
      return res.sendError(C.FEATURE_NOT_LICENSED, "未授權功能：surveillance");
    }
    if (playbackId && !nvrStreamService.isPlaybackSessionOwner(deviceId, playbackId, req.user.id)) {
      return deny(res, "該回放工作階段已結束或不屬於目前使用者");
    }
  }

  const token = jwt.sign({ path, deviceId, playbackId, userId: req.user.id }, signingKey, { audience, expiresIn: 60 });
  return res.sendSuccess({ token });
}));

// MediaMTX authHTTP 透過 loopback 送入。回傳值僅供 MediaMTX 判斷是否允許握手。
router.post("/validate", asyncHandler(async (req, res) => {
  if (!loopback.has(req.socket.remoteAddress) || req.headers["x-forwarded-for"] != null) {
    return deny(res, "影像驗證僅供本機服務使用");
  }
  const { action, protocol, path, token } = req.body || {};
  if (action !== "read" || protocol !== "webrtc" || typeof token !== "string") {
    return deny(res, "無效的影像串流憑證");
  }
  let grant;
  try {
    grant = jwt.verify(token, signingKey, { audience, algorithms: ["HS256"] });
  } catch {
    return deny(res, "無效的影像串流憑證");
  }
  if (grant.path !== path || (grant.playbackId &&
    !nvrStreamService.isPlaybackSessionOwner(grant.deviceId, grant.playbackId, grant.userId))) {
    return deny(res, "無效的影像串流憑證");
  }
  const active = await db.query("SELECT 1 FROM active_devices WHERE id = ?", [grant.deviceId]);
  if (!active.length) return deny(res, "設備已不存在");
  return res.sendSuccess(null);
}));

module.exports = router;
