const express = require("express");
const asyncHandler = require("../utils/asyncHandler");
const { authenticate, requireAdmin } = require("../middleware/authMiddleware");
const { validateRequired } = require("../middleware/validation");
const C = require("../utils/apiErrorCodes");
const { throwApiError } = require("../utils/apiErrors");
const externalSyncService = require("../services/externalIntegration/externalSyncService");
const { previewLateAccessDay } = require("../services/externalIntegration/externalAccessSync");
const {
  getAdapter,
  isValidEventType,
  listEventTypes,
} = require("../services/externalIntegration/eventTypeRegistry");

const router = express.Router();

router.use(authenticate, requireAdmin);

router.get(
  "/event-types",
  asyncHandler(async (_req, res) => {
    res.sendSuccess({ eventTypes: listEventTypes() });
  }),
);

/**
 * GET /api/external-sync/configs?eventType=
 * 無 eventType 時回傳全部 configs + eventTypes 目錄
 */
router.get(
  "/configs",
  asyncHandler(async (req, res) => {
    const raw = req.query?.eventType;
    if (raw == null || String(raw).trim() === "") {
      const configs = await externalSyncService.listConfigs();
      res.sendSuccess({ configs, eventTypes: listEventTypes() });
      return;
    }
    const eventType = String(raw).trim();
    if (!isValidEventType(eventType)) {
      throwApiError(C.VALIDATION_CUSTOM, "不支援的 eventType", { statusCode: 400 });
    }
    const adapter = getAdapter(eventType);
    const config = await externalSyncService.getConfig(eventType);
    res.sendSuccess({
      config,
      fields: adapter.catalog,
      filterSchema: adapter.filterSchema,
      eventTypes: listEventTypes(),
    });
  }),
);

router.put(
  "/configs",
  validateRequired(
    "eventType",
    "dbType",
    "host",
    "port",
    "database",
    "username",
    "targetTable",
    "mappings",
  ),
  asyncHandler(async (req, res) => {
    const eventType = String(req.body?.eventType ?? "").trim();
    if (!isValidEventType(eventType)) {
      throwApiError(C.VALIDATION_CUSTOM, "不支援的 eventType", { statusCode: 400 });
    }
    const saved = await externalSyncService.upsertConfig(req.body || {});
    if (global.__externalSyncHandle?.reschedule) {
      global.__externalSyncHandle.reschedule();
    }
    res.sendSuccess({ id: saved.id });
  }),
);

router.get(
  "/configs/:eventType/runs",
  asyncHandler(async (req, res) => {
    res.sendSuccess(await externalSyncService.getDeliveryHistory(req.params.eventType));
  }),
);

router.get(
  "/configs/access_control/late-review",
  asyncHandler(async (req, res) => {
    res.sendSuccess(await previewLateAccessDay(getAdapter("access_control"), req.query.day));
  }),
);

router.delete(
  "/configs/:eventType",
  asyncHandler(async (req, res) => {
    const eventType = String(req.params.eventType ?? "").trim();
    if (!isValidEventType(eventType)) {
      throwApiError(C.VALIDATION_CUSTOM, "不支援的 eventType", { statusCode: 400 });
    }
    await externalSyncService.deleteConfig(eventType);
    if (global.__externalSyncHandle?.reschedule) {
      global.__externalSyncHandle.reschedule();
    }
    res.sendSuccess({ ok: true });
  }),
);

router.post(
  "/test-connection",
  validateRequired("dbType", "host", "port", "database", "username"),
  asyncHandler(async (req, res) => {
    const dbType = String(req.body?.dbType ?? "").trim().toLowerCase();
    const host = String(req.body?.host ?? "").trim();
    const port = Number(req.body?.port);
    const database = String(req.body?.database ?? "").trim();
    const username = String(req.body?.username ?? "").trim();
    const password = String(req.body?.password ?? "");
    const targetTable = String(req.body?.targetTable ?? "").trim();
    const columns = req.body?.columns;
    if (targetTable && (!Array.isArray(columns) || !columns.length ||
      (dbType === "sqlserver" && columns.length >= 2000) ||
      columns.some((column) => typeof column !== "string" || !column.trim()))) {
      throwApiError(C.EXTERNAL_SYNC_VALIDATION_FAILED, "請先填寫需檢查的目標欄位", { statusCode: 400 });
    }
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      throwApiError(C.VALIDATION_CUSTOM, "Port 必須為 1–65535", { statusCode: 400 });
    }

    const result = await externalSyncService.testExternalDbConnection({
      dbType,
      host,
      port: Math.trunc(port),
      database,
      username,
      password,
      eventType: req.body?.eventType,
      targetTable,
      columns: targetTable ? columns.map((column) => column.trim()) : [],
    });
    res.sendSuccess({ ok: true, ...result });
  }),
);

module.exports = router;
