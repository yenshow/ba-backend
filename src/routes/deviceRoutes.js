const express = require("express");
const router = express.Router();
const deviceService = require("../services/devices/deviceService");
const { FIXED_DEVICE_TYPES } = require("../constants/deviceTypes");
const deviceModelService = require("../services/devices/deviceModelService");
const deviceStreamService = require("../services/devices/deviceStreamService");
const nvrStreamService = require("../services/devices/nvrStreamService");
const deviceConnectivityService = require("../services/devices/deviceConnectivityService");
const {
  soyalNodesService,
} = require("../services/accessControl/soyal");
const config = require("../config");
const C = require("../utils/apiErrorCodes");
const { throwApiError } = require("../utils/apiErrors");
const {
  authenticate,
  requirePermission,
  requireAnyPermission,
  requirePlatformAdmin,
} = require("../middleware/authMiddleware");

const requireNvrPlayback = requireAnyPermission([
  "system.video_surveillance.playback",
  "system.alert_log.playback",
]);
const { requireFeature } = require("../middleware/licenseMiddleware");
const { disableHttpCache } = require("../middleware/common");
const asyncHandler = require("../utils/asyncHandler");
const { validateIntegers } = require("../middleware/validation");

// 以下路由皆需登入
router.use(authenticate);

const requireDeviceModelsUnlocked = (req, res, next) => {
  if (!config.deviceModelsLocked) {
    return next();
  }
  throwApiError(
    C.DEVICE_MODEL_MANAGEMENT_LOCKED,
    "產品環境的設備型號由系統 catalog 管理，不允許新增、修改或刪除",
  );
};

// ========== 設備類型 API ==========
// 注意：必須放在 /:id 之前，避免路由衝突

// 取得所有設備類型（固定清單，見 constants/deviceTypes.js）
router.get("/types", disableHttpCache, (req, res) => {
  res.sendSuccess({ device_types: FIXED_DEVICE_TYPES });
});

// 設備類型固定：只提供列表（GET /types）

// ========== 設備型號 API ==========
// 注意：必須放在 /:id 之前，避免路由衝突

// 取得設備型號列表（支援按類型篩選）
router.get(
  "/models",
  disableHttpCache,
  asyncHandler(async (req, res) => {
    const { type_code, category_code } = req.query;
    const result = await deviceModelService.getAllDeviceModels({
      type_code,
      category_code,
    });
    res.sendSuccess(result);
  }),
);

// 取得單一設備型號
router.get(
  "/models/:id",
  disableHttpCache,
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const result = await deviceModelService.getDeviceModelById(parseInt(id));
    res.sendSuccess(result);
  }),
);

// 建立設備型號（僅 platform admin）
router.post(
  "/models",
  requirePlatformAdmin,
  requireDeviceModelsUnlocked,
  requirePermission("system.equipment_management.device.create"),
  asyncHandler(async (req, res) => {
    const result = await deviceModelService.createDeviceModel(
      req.body,
      req.user.id,
    );
    res.sendSuccess(result, 201);
  }),
);

// 更新設備型號（僅 platform admin）
router.put(
  "/models/:id",
  requirePlatformAdmin,
  requireDeviceModelsUnlocked,
  requirePermission("system.equipment_management.device.update"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const result = await deviceModelService.updateDeviceModel(
      parseInt(id),
      req.body,
      req.user.id,
    );
    res.sendSuccess(result);
  }),
);

// 刪除設備型號（僅 platform admin）
router.delete(
  "/models/:id",
  requirePlatformAdmin,
  requireDeviceModelsUnlocked,
  requirePermission("system.equipment_management.device.delete"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const result = await deviceModelService.deleteDeviceModel(parseInt(id));
    res.sendSuccess(result);
  }),
);

// ========== 設備 API ==========

// 取得設備連線狀態快照（不落 DB；供設備管理頁 initial render）
// - 可用 type_code 篩選（回該類型全部設備的狀態）
// - 或用 device_ids=1,2,3 指定清單
router.get(
  "/connectivity",
  disableHttpCache,
  asyncHandler(async (req, res) => {
    const { type_code, device_ids, debug } = req.query;
    // 若指定 device_ids：即時檢測一次，避免一直 unknown（特別是剛重啟/剛進頁面）
    let debugResult = null;
    if (device_ids) {
      const ids = String(device_ids)
        .split(",")
        .map((x) => parseInt(String(x).trim(), 10))
        .filter((n) => Number.isFinite(n));
      if (ids.length > 0) {
        const shouldDebug = String(debug || "").trim() === "1";
        const r =
          await deviceConnectivityService.checkAndBroadcastConnectivityByDeviceIds(
            ids,
          );
        debugResult = shouldDebug ? r : null;
      }
    }
    const result = await deviceConnectivityService.getConnectivitySnapshot({
      type_code,
      device_ids,
    });
    res.sendSuccess({
      ...result,
      ...(debugResult ? { debug: debugResult } : {}),
    });
  }),
);

// 取得設備列表（支援篩選）
router.get(
  "/",
  disableHttpCache,
  asyncHandler(async (req, res) => {
    const { type_code, group, enabled, limit, offset, orderBy, order } = req.query;
    const result = await deviceService.getDevices({
      type_code,
      group: group && String(group).trim() ? String(group).trim() : undefined,
      enabled:
        enabled === undefined || enabled === null || enabled === ""
          ? undefined
          : enabled,
      limit: limit ? parseInt(limit) : undefined,
      offset: offset ? parseInt(offset) : undefined,
      orderBy,
      order,
    });
    res.sendSuccess(result);
  }),
);

// 取得攝影機群組列表（供篩選下拉，須在 /:id 之前）
router.get(
  "/groups",
  disableHttpCache,
  asyncHandler(async (req, res) => {
    const { type_code } = req.query;
    if (type_code !== "camera") {
      return res.sendSuccess({ groups: [] });
    }
    const groups = await deviceService.getCameraGroups();
    res.sendSuccess({ groups });
  }),
);

// ========== 攝影機串流 API（監看頁要 surveillance；人流／車牌預覽見 stream 服務 Feature 閘門）==========
router.post(
  "/:id/stream/start",
  disableHttpCache,
  requirePermission("system.video_surveillance.stream.control"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id);
    const variant = req.query.variant || req.body?.variant;
    const result = await deviceStreamService.startStream(id, { variant });
    res.sendSuccess(result);
  }),
);

router.post(
  "/:id/stream/stop",
  disableHttpCache,
  requirePermission("system.video_surveillance.stream.control"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id);
    const variant = req.query.variant || req.body?.variant;
    await deviceStreamService.stopStream(id, { variant });
    res.sendSuccess({ message: "串流已停止" });
  }),
);

router.get(
  "/:id/stream/status",
  disableHttpCache,
  requireFeature("surveillance"),
  requirePermission("system.video_surveillance"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id);
    const variant = req.query.variant;
    const result = await deviceStreamService.getStreamStatus(id, { variant });
    res.sendSuccess(result);
  }),
);

// ========== NVR 虛擬通道（ISAPI 通道／即時／回放）==========
router.get(
  "/:id/nvr/channels",
  disableHttpCache,
  requireFeature("surveillance"),
  requirePermission("system.video_surveillance"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const result = await nvrStreamService.listChannels(id);
    res.sendSuccess(result);
  }),
);

// ========== 701ServerSQL 虛擬站號／門點（不建子設備）==========
router.get(
  "/:id/soyal/nodes",
  disableHttpCache,
  requireFeature("people_counting"),
  requireAnyPermission([
    "system.equipment_management",
    "system.people_counting",
  ]),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const result = await soyalNodesService.listNodes(id);
    res.sendSuccess(result);
  }),
);

router.post(
  "/:id/nvr/channels/:proxyChannelId/stream/start",
  disableHttpCache,
  requireFeature("surveillance"),
  requirePermission("system.video_surveillance.stream.control"),
  validateIntegers("id", "proxyChannelId"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const proxyChannelId = parseInt(req.params.proxyChannelId, 10);
    const result = await nvrStreamService.startChannelStream(id, proxyChannelId);
    res.sendSuccess(result);
  }),
);

router.post(
  "/:id/nvr/channels/:proxyChannelId/stream/stop",
  disableHttpCache,
  requireFeature("surveillance"),
  requirePermission("system.video_surveillance.stream.control"),
  validateIntegers("id", "proxyChannelId"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const proxyChannelId = parseInt(req.params.proxyChannelId, 10);
    const result = await nvrStreamService.stopChannelStream(id, proxyChannelId);
    res.sendSuccess(result);
  }),
);

router.post(
  "/:id/nvr/search",
  disableHttpCache,
  requireFeature("surveillance"),
  requirePermission("system.video_surveillance"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const result = await nvrStreamService.searchRecordings(id, req.body || {});
    res.sendSuccess(result);
  }),
);

router.get(
  "/:id/nvr/calendar",
  disableHttpCache,
  requireFeature("surveillance"),
  requirePermission("system.video_surveillance"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const result = await nvrStreamService.listCalendarDays(id, req.query || {});
    res.sendSuccess(result);
  }),
);

router.post(
  "/:id/nvr/playback/start",
  disableHttpCache,
  requireFeature("surveillance"),
  requireNvrPlayback,
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const result = await nvrStreamService.startPlayback(id, req.body || {}, req.user.id);
    res.sendSuccess(result);
  }),
);

router.post(
  "/:id/nvr/playback/stop",
  disableHttpCache,
  requireFeature("surveillance"),
  requireNvrPlayback,
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const sessionId = req.body?.sessionId || req.body?.session_id;
    const result = await nvrStreamService.stopPlayback(id, sessionId, req.user.id);
    res.sendSuccess(result);
  }),
);

router.post(
  "/:id/nvr/download",
  disableHttpCache,
  requireFeature("surveillance"),
  requirePermission("system.video_surveillance.playback.download"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const result = await nvrStreamService.downloadRecording(id, req.body || {});
    res.setHeader("Content-Type", result.contentType || "video/mp4");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${result.filename}"`,
    );
    res.setHeader("Cache-Control", "no-store");
    if (result.contentLength) {
      res.setHeader("Content-Length", result.contentLength);
    }
    const upstream = result.stream;
    const abort = () => {
      if (upstream && typeof upstream.destroy === "function") upstream.destroy();
    };
    req.on("close", abort);
    res.on("close", abort);
    upstream.on("error", () => {
      abort();
      if (!res.headersSent) {
        res.status(502).end();
        return;
      }
      res.destroy();
    });
    upstream.pipe(res);
  }),
);

// 取得單一設備（必須放在最後，避免與 /types 和 /models 衝突）
router.get(
  "/:id",
  disableHttpCache,
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const result = await deviceService.getDeviceById(parseInt(id), {
      forApi: true,
    });
    res.sendSuccess(result);
  }),
);

// 創建設備
router.post(
  "/",
  requirePermission("system.equipment_management.device.create"),
  asyncHandler(async (req, res) => {
    const result = await deviceService.createDevice(req.body, req.user.id);
    res.sendSuccess(result, 201);
  }),
);

// 更新設備
router.put(
  "/:id",
  requirePermission("system.equipment_management.device.update"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const result = await deviceService.updateDevice(
      parseInt(id),
      req.body,
      req.user.id,
    );
    res.sendSuccess(result);
  }),
);

// 刪除設備
router.delete(
  "/:id",
  requirePermission("system.equipment_management.device.delete"),
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const userId = req.user?.id;
    const result = await deviceService.deleteDevice(parseInt(id), userId);
    res.sendSuccess(result);
  }),
);

module.exports = router;
