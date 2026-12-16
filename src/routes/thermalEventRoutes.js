/**
 * 火災檢測 TMA 事件查詢（警報詳情看當時雙圖）。
 */
const express = require("express");
const asyncHandler = require("../utils/asyncHandler");
const {
  authenticate,
  requireAnyPermission,
} = require("../middleware/authMiddleware");
const { validateIntegers } = require("../middleware/validation");
const C = require("../utils/apiErrorCodes");
const { throwApiError } = require("../utils/apiErrors");
const {
  getThermalEventById,
  getLatestThermalEvent,
} = require("../services/thermal/isapiThermalPersistence");

const router = express.Router();

router.use(
  authenticate,
  requireAnyPermission(["system.fire", "system.alert_log"]),
);

const positiveInt = (value) => {
  if (value == null || String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const alertId = positiveInt(req.query.alertId);
    const deviceId = positiveInt(req.query.deviceId);
    const regionId = positiveInt(req.query.regionId);
    if (alertId == null && deviceId == null) {
      throwApiError(C.BAD_REQUEST, "需提供 alertId 或 deviceId");
    }
    const event = await getLatestThermalEvent({ alertId, deviceId, regionId });
    if (!event) {
      throwApiError(C.NOT_FOUND, "找不到熱成像事件");
    }
    res.sendSuccess({ event });
  }),
);

router.get(
  "/:id",
  validateIntegers("id"),
  asyncHandler(async (req, res) => {
    const event = await getThermalEventById(req.params.id);
    if (!event) {
      throwApiError(C.NOT_FOUND, "找不到熱成像事件");
    }
    res.sendSuccess({ event });
  }),
);

module.exports = router;
