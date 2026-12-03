/**
 * 701ServerSQL TCP-Link 環境設定／狀態 API（admin；status 亦可供門禁監看）
 */

const express = require("express");
const {
  authenticate,
  requireAdmin,
  requirePermission,
} = require("../middleware/authMiddleware");
const asyncHandler = require("../utils/asyncHandler");
const C = require("../utils/apiErrorCodes");
const { throwApiError } = require("../utils/apiErrors");
const {
  soyalConfigService,
  soyalPollerService,
  soyalStatusService,
} = require("../services/accessControl/soyal");
const logger = require("../utils/logger");

const routeLogger = logger.createLogger("soyalLinkRoutes");
const router = express.Router();

router.get(
  "/config",
  authenticate,
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const config = await soyalConfigService.getConfig();
    res.sendSuccess({
      config: soyalConfigService.toPublicConfig(config),
    });
  }),
);

router.put(
  "/config",
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    try {
      const saved = await soyalConfigService.saveConfig(req.body || {});
      const reconcile = await soyalPollerService.reconcile();
      res.sendSuccess({
        config: soyalConfigService.toPublicConfig(saved),
        reconcile,
        message: saved.enabled
          ? "701 連線設定已儲存並套用輪詢"
          : "701 連線設定已儲存（輪詢已關閉）",
      });
    } catch (error) {
      if (error?.statusCode === 400) {
        throwApiError(C.VALIDATION_CUSTOM, error.message, {
          statusCode: 400,
        });
      }
      routeLogger.error("儲存 701 設定失敗", {
        error: error?.message || String(error),
      });
      throw error;
    }
  }),
);

router.post(
  "/test-connection",
  authenticate,
  requireAdmin,
  asyncHandler(async (req, res) => {
    try {
      const result = await soyalPollerService.testConnection(req.body || {});
      res.sendSuccess({
        ok: result.ok,
        snapshot: result.snapshot,
        message: result.ok
          ? "701 測試連線成功"
          : "701 測試連線完成但狀態異常",
      });
    } catch (error) {
      if (error?.statusCode === 400) {
        throwApiError(C.VALIDATION_CUSTOM, error.message, {
          statusCode: 400,
        });
      }
      routeLogger.warn("701 測試連線失敗", {
        error: error?.message || String(error),
      });
      throwApiError(C.BAD_GATEWAY, error?.message || "701 測試連線失敗", {
        statusCode: 502,
        details: error?.message || String(error),
      });
    }
  }),
);

router.get(
  "/status",
  authenticate,
  requirePermission("system.people_counting"),
  asyncHandler(async (_req, res) => {
    const status = await soyalStatusService.buildStatus();
    res.sendSuccess(status);
  }),
);

module.exports = router;
