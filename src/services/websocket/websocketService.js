/**
 * WebSocket 服務
 * 使用 Socket.IO 提供即時推送功能
 */

const config = require("../../config");
const logger = require("../../utils/logger");
const { isOriginAllowed } = require("../../utils/corsOrigin");
const userService = require("../platform/userService");
const permissionService = require("../../access/permissionService");
const {
  SOCKET_CONNECT_TIMEOUT_MS,
  SOCKET_PING_INTERVAL_MS,
  SOCKET_PING_TIMEOUT_MS,
  DEVICE_STATUS_DEDUPE_TTL_MS,
} = require("../../config/realtimeTiming");

const {
  getEventPermissionCodes,
  getSnapshotSystemPermissionCode,
} = require("./wsEventPermissions");

let ioInstance = null;
const wsLogger = logger.createLogger("WebSocket");

const APP_ROOMS = new Set(["central", "construction"]);
const ROOMS_ALL_APPS = ["app:central", "app:construction"];
const PERM_ROOM_PREFIX = "perm:";

/**
 * 檢查 Socket.IO 實例是否可用
 * @returns {boolean}
 */
function isAvailable() {
  if (!ioInstance) {
    // 避免在啟動初期刷屏，僅用 warn，並保持結構化欄位
    wsLogger.warn("Socket.IO 實例尚未初始化，跳過事件推送", {
      event: "ws:emit:skip",
    });
    return false;
  }
  return true;
}

/**
 * 通用的 WebSocket 事件推送函數（帶錯誤處理和日誌）
 * 預設依 wsEventPermissions 推 perm rooms，否則推 app rooms
 * @param {string} eventName - 事件名稱
 * @param {*} data - 事件資料
 * @param {Object} options - 選項
 * @param {string} options.logMessage - 日誌訊息（可選）
 * @param {string[]} options.rooms - 推送的 rooms（可選；如 user:{id}）
 * @param {string|string[]} options.permissionCodes - 覆寫預設 perm rooms（可選）
 * @param {boolean} options.forceBroadcast - 強制全廣播 io.emit（可選；預設 false）
 */
function resolveTargetRooms(eventName, options = {}) {
  const { rooms, permissionCodes } = options;

  if (Array.isArray(rooms) && rooms.length > 0) {
    return rooms.filter(Boolean);
  }

  const codes = getEventPermissionCodes(eventName, permissionCodes);
  if (codes.length > 0) {
    return codes.map((code) => `${PERM_ROOM_PREFIX}${code}`);
  }

  return ROOMS_ALL_APPS;
}

function safeEmit(eventName, data, options = {}) {
  if (!isAvailable()) {
    return;
  }

  const { logMessage, forceBroadcast } = options;

  let targetRooms;
  if (forceBroadcast === true) {
    ioInstance.emit(eventName, data);
  } else {
    targetRooms = resolveTargetRooms(eventName, options);
    for (const room of targetRooms) {
      ioInstance.to(room).emit(eventName, data);
    }
  }

  if (logMessage) {
    wsLogger.debug("推送事件", {
      event: eventName,
      message: logMessage,
      rooms: targetRooms,
    });
  }
}

/**
 * 初始化 WebSocket 服務
 * @param {Object} httpServer - HTTP 伺服器實例
 * @returns {Object} Socket.IO 實例
 */
function initializeWebSocket(httpServer) {
  const { Server } = require("socket.io");
  const {
    attachTalkHandlers,
  } = require("../intercom/intercomTalkGateway");

  // 解析允許的來源（與 Express CORS 配置一致）
  const allowedOrigins = config.cors.origins.length
    ? config.cors.origins
    : ["http://localhost:3000"];

  ioInstance = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        // 使用與 Express CORS 相同的邏輯
        if (isOriginAllowed(origin, allowedOrigins)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
      methods: ["GET", "POST"],
    },
    connectTimeout: SOCKET_CONNECT_TIMEOUT_MS,
    pingTimeout: SOCKET_PING_TIMEOUT_MS,
    pingInterval: SOCKET_PING_INTERVAL_MS,
  });

  const logConnections = true;

  const ensureSessionLog = (socket) => {
    if (!socket.data.sessionLog) {
      socket.data.sessionLog = { logged: false, permReady: false };
    }
    return socket.data.sessionLog;
  };

  const maybeLogSessionReady = (socket) => {
    if (!logConnections) return;
    const session = socket.data.sessionLog;
    if (!session || session.logged || !session.permReady || !session.app) {
      return;
    }
    session.logged = true;
    wsLogger.info("WebSocket 會話就緒", {
      event: "ws:session:ready",
      socketId: socket.id,
      userId: session.userId ?? null,
      role: session.role ?? null,
      permissionCount: session.permissionCount ?? 0,
      app: session.app,
      room: `app:${session.app}`,
    });
  };

  ioInstance.on("connection", (socket) => {
    ensureSessionLog(socket);

    // 依 permissions 自動加入 rooms（不依賴 license；由後端驗證 token）
    (async () => {
      const session = ensureSessionLog(socket);
      try {
        const token = String(socket.handshake?.auth?.token || "").trim();
        if (!token) {
          session.permReady = true;
          session.permissionCount = 0;
          maybeLogSessionReady(socket);
          return;
        }

        const decoded = userService.verifyToken(token);
        if (!decoded?.id) {
          session.permReady = true;
          session.permissionCount = 0;
          maybeLogSessionReady(socket);
          return;
        }

        const versionCheck = await userService.verifyTokenVersion(decoded);
        if (!versionCheck.ok) {
          session.permReady = true;
          session.permissionCount = 0;
          maybeLogSessionReady(socket);
          return;
        }

        const role = decoded.role || null;
        const result = await permissionService.getEffectivePermissionsForUser(
          decoded.id,
          role,
        );
        const codes = Array.isArray(result?.codes) ? result.codes : [];

        socket.data.userId = decoded.id;
        socket.data.role = decoded.role;
        socket.data.permissions = codes;
        socket.join(`user:${decoded.id}`);

        for (const code of codes) {
          if (!code) continue;
          socket.join(`${PERM_ROOM_PREFIX}${code}`);
        }

        session.userId = decoded.id;
        session.role = decoded.role;
        session.permissionCount = codes.length;
        session.permReady = true;
        maybeLogSessionReady(socket);
      } catch (error) {
        wsLogger.warn("permission rooms join 失敗", {
          socketId: socket.id,
          event: "ws:perm:join:error",
          error: error?.message || String(error),
        });
        session.permReady = true;
        maybeLogSessionReady(socket);
      }
    })();

    // App 識別：client:hello 加入 app:central | app:construction
    socket.on("client:hello", (payload = {}) => {
      try {
        const app = String(payload?.app || "").trim();
        if (!APP_ROOMS.has(app)) {
          wsLogger.warn("client:hello app 不合法，忽略", {
            socketId: socket.id,
            event: "ws:client:hello:invalid",
            app,
          });
          return;
        }

        socket.join(`app:${app}`);

        const session = ensureSessionLog(socket);
        session.app = app;
        maybeLogSessionReady(socket);
      } catch (error) {
        wsLogger.warn("處理 client:hello 失敗", {
          socketId: socket.id,
          event: "ws:client:hello:error",
          error: error?.message || String(error),
        });
      }
    });

    attachTalkHandlers(socket);

    socket.on("disconnect", (reason) => {
      if (logConnections) {
        wsLogger.info("客戶端已斷開", {
          socketId: socket.id,
          event: "ws:disconnect",
          reason,
        });
      }
    });

    // 客戶端錯誤處理
    socket.on("error", (error) => {
      wsLogger.warn("客戶端錯誤", {
        socketId: socket.id,
        event: "ws:client:error",
        error: error?.message || error,
      });
    });
  });

  wsLogger.info("WebSocket 服務已初始化", { event: "ws:init" });
  return ioInstance;
}

/**
 * 獲取 Socket.IO 實例
 * @returns {Object|null} Socket.IO 實例
 */
function closeWebSocket() {
  if (!ioInstance) return;
  ioInstance.disconnectSockets(true);
  ioInstance.close();
  ioInstance = null;
}

function getIO() {
  return ioInstance;
}

/**
 * 推送新警報事件
 * @param {Object} alert - 警報資料
 */
function emitAlertNew(alert) {
  safeEmit("alert:new", alert, {
    logMessage: `警報 ID: ${alert.id}`,
  });
}

/**
 * 推送警報更新事件
 * @param {Object} alert - 更新後的警報資料
 * @param {string} oldStatus - 舊狀態
 * @param {string} newStatus - 新狀態
 */
function emitAlertUpdated(alert, oldStatus, newStatus, { ruleChanged = false } = {}) {
  safeEmit(
    "alert:updated",
    {
      alert,
      oldStatus,
      newStatus,
      ...(ruleChanged ? { ruleChanged: true } : {}),
      timestamp: new Date().toISOString(),
    },
    {
      logMessage: `警報 ID: ${alert.id}, ${oldStatus} -> ${newStatus}`,
    },
  );
}

/**
 * 推送未解決警報數量變化事件
 * @param {number} count - 未解決警報數量
 */
function emitAlertCount(count) {
  safeEmit("alert:count", { count, timestamp: new Date().toISOString() }, {});
}

/**
 * 每日日界線批次結案後廣播（避免逐筆 alert:updated 風暴）
 * @param {{ resolvedCount: number, occurredAt: string, timezone: string }} data
 */
function emitAlertDailyRollover(data) {
  safeEmit(
    "alert:daily_rollover",
    {
      resolvedCount: data.resolvedCount,
      occurredAt: data.occurredAt,
      timezone: data.timezone,
      timestamp: new Date().toISOString(),
    },
    {
      logMessage: `日界線結案 ${data.resolvedCount} 筆`,
    },
  );
}

/**
 * 推送設備狀態變化事件
 * @param {string} system - 系統名稱 (environment, lighting, device)
 * @param {number} sourceId - 來源 ID (systemId 或 deviceId)
 * @param {string} status - 狀態 (online, offline)
 * @param {number} [deviceId] - 可選的設備 ID（用於前端設備管理頁面）
 */
const deviceStatusDedupe = new Map(); // key -> lastTs
let lastDedupeSweepAt = 0;

function sweepDeviceStatusDedupe(now) {
  // 只有在 map 變大或距離上次清理較久才掃描，避免每次 emit 都 O(n)
  const shouldSweep =
    deviceStatusDedupe.size > 2000 || now - lastDedupeSweepAt > 30_000;
  if (!shouldSweep) return;

  for (const [k, ts] of deviceStatusDedupe.entries()) {
    if (now - ts > DEVICE_STATUS_DEDUPE_TTL_MS) {
      deviceStatusDedupe.delete(k);
    }
  }
  lastDedupeSweepAt = now;
}

function emitDeviceStatus(system, sourceId, status, deviceId = null) {
  const now = Date.now();
  const dedupeKey = `${system}:${String(sourceId)}:${String(status)}`;
  const lastTs = deviceStatusDedupe.get(dedupeKey);
  if (lastTs && now - lastTs < DEVICE_STATUS_DEDUPE_TTL_MS) {
    return;
  }
  deviceStatusDedupe.set(dedupeKey, now);
  sweepDeviceStatusDedupe(now);

  safeEmit(
    "monitoring:device:status",
    {
      system,
      sourceId,
      deviceId: deviceId || sourceId, // 如果是 device 系統，deviceId = sourceId；否則使用提供的 deviceId
      status,
      timestamp: new Date().toISOString(),
    },
    {
      logMessage: `${system}, ${sourceId}, ${status}`,
    },
  );
}

/**
 * 批次推送設備狀態變化事件
 * @param {Array} updates - 狀態更新陣列
 * @param {Object} updates[].system - 系統名稱 (environment, lighting, device)
 * @param {number} updates[].sourceId - 來源 ID (systemId 或 deviceId)
 * @param {string} updates[].status - 狀態 (online, offline)
 * @param {number} [updates[].deviceId] - 可選的設備 ID（用於前端設備管理頁面）
 */
function emitBatchDeviceStatus(updates) {
  if (!updates || updates.length === 0) {
    return;
  }

  // 按系統和狀態分組，減少推送次數
  const grouped = updates.reduce((acc, update) => {
    const key = `${update.system}:${update.status}`;
    if (!acc[key]) {
      acc[key] = {
        system: update.system,
        status: update.status,
        updates: [],
      };
    }
    const entry = {
      sourceId: update.sourceId,
      deviceId: update.deviceId || update.sourceId, // 如果是 device 系統，deviceId = sourceId；否則使用提供的 deviceId
    };
    if (Array.isArray(update.modules) && update.modules.length > 0) {
      entry.modules = update.modules;
    }
    acc[key].updates.push(entry);
    return acc;
  }, {});

  // 為每個系統-狀態組合推送批次事件
  Object.values(grouped).forEach((group) => {
    safeEmit(
      "monitoring:device:status:batch",
      {
        system: group.system,
        status: group.status,
        updates: group.updates,
        timestamp: new Date().toISOString(),
      },
      {
        logMessage: `${group.system} (${group.status}): ${group.updates.length} 個設備`,
      },
    );
  });
}

/**
 * 推送監控快照變更（uiStatus / raw / error 等 UI 所需欄位）
 * @param {{ system: string, items: object[], fetchedAt: string }} payload
 */
function emitMonitoringSnapshotUpdated(payload) {
  if (
    !payload?.system ||
    !Array.isArray(payload.items) ||
    payload.items.length === 0
  ) {
    return;
  }

  safeEmit(
    "monitoring:snapshot:updated",
    {
      system: payload.system,
      items: payload.items,
      fetchedAt: payload.fetchedAt || new Date().toISOString(),
      timestamp: new Date().toISOString(),
    },
    {
      logMessage: `${payload.system}: ${payload.items.length} 筆快照變更`,
      permissionCodes: getSnapshotSystemPermissionCode(payload.system),
    },
  );
}

/**
 * 推送設備創建事件
 * @param {Object} data - 事件資料
 * @param {Object} data.device - 設備資料
 * @param {number} data.userId - 創建用戶 ID
 */
function emitDeviceCreated(data) {
  safeEmit(
    "device:created",
    {
      device: data.device,
      userId: data.userId,
      timestamp: new Date().toISOString(),
    },
    {
      logMessage: `設備 ID: ${data.device?.id}`,
    },
  );
}

/**
 * 推送設備更新事件
 * @param {Object} data - 事件資料
 * @param {Object} data.device - 更新後的設備資料
 * @param {Object} data.changes - 變更的欄位（可選）
 * @param {number} data.userId - 更新用戶 ID
 */
function emitDeviceUpdated(data) {
  safeEmit(
    "device:updated",
    {
      device: data.device,
      changes: data.changes || {},
      userId: data.userId,
      timestamp: new Date().toISOString(),
    },
    {
      logMessage: `設備 ID: ${data.device?.id}`,
    },
  );
}

/**
 * 推送設備刪除事件
 * @param {Object} data - 事件資料
 * @param {number} data.deviceId - 設備 ID
 * @param {number} data.userId - 刪除用戶 ID（可選）
 */
function emitDeviceDeleted(data) {
  safeEmit(
    "device:deleted",
    {
      deviceId: data.deviceId,
      userId: data.userId,
      timestamp: new Date().toISOString(),
    },
    {
      logMessage: `設備 ID: ${data.deviceId}`,
    },
  );
}

/**
 * 推送環境感測器讀數事件（方案 B 統一契約）
 * @param {Object} data
 * @param {number} data.locationId - 位置 ID
 * @param {string} data.recordedAt - 讀數時間（ISO）
 * @param {Object} data.data - 感測值（含 derived）
 * @param {Array<{deviceId:number,status:'online'|'offline'}>} data.devices - 本次相關設備連線狀態
 */
function emitEnvironmentReading(data) {
  const recordedAt = data.recordedAt || new Date().toISOString();
  const payloadData =
    data.data && typeof data.data === "object" ? data.data : {};

  const devices = Array.isArray(data.devices)
    ? data.devices
        .map((d) => ({
          deviceId: Number(d.deviceId ?? d.device_id),
          status:
            String(d.status || "").toLowerCase() === "online"
              ? "online"
              : "offline",
        }))
        .filter((d) => Number.isFinite(d.deviceId))
    : [];

  const eventData = {
    locationId: data.locationId,
    recordedAt,
    data: payloadData,
    devices,
    timestamp: new Date().toISOString(),
  };

  safeEmit("environment:reading:new", eventData, {
    logMessage: `位置 ID: ${data.locationId}`,
  });
}

/** 門禁事件寫入／手動開門後推送；前端監聽 people-counting:access-control:event */
function emitIsapiAccessEvent(context) {
  const ctx = context && typeof context === "object" ? context : {};
  const payload = {
    source:
      ctx.source === "manual"
        ? "manual"
        : ctx.source === "soyal"
          ? "soyal"
          : "isapi",
    timestamp: new Date().toISOString(),
  };
  const locationId =
    ctx.locationId != null && Number.isFinite(Number(ctx.locationId))
      ? Math.trunc(Number(ctx.locationId))
      : null;
  const deviceId =
    ctx.deviceId != null && Number.isFinite(Number(ctx.deviceId))
      ? Math.trunc(Number(ctx.deviceId))
      : null;
  const deviceRole =
    ctx.deviceRole === "entry" || ctx.deviceRole === "exit"
      ? ctx.deviceRole
      : undefined;
  const eventCameraDeviceId =
    ctx.eventCameraDeviceId != null &&
    Number.isFinite(Number(ctx.eventCameraDeviceId)) &&
    Number(ctx.eventCameraDeviceId) > 0
      ? Math.trunc(Number(ctx.eventCameraDeviceId))
      : undefined;

  if (locationId != null) payload.locationId = locationId;
  if (deviceId != null) payload.deviceId = deviceId;
  if (deviceRole) payload.deviceRole = deviceRole;
  if (eventCameraDeviceId != null) {
    payload.eventCameraDeviceId = eventCameraDeviceId;
    if (Number.isSafeInteger(ctx.eventCameraNvrTrackId) && ctx.eventCameraNvrTrackId > 0) {
      payload.eventCameraNvrTrackId = ctx.eventCameraNvrTrackId;
    }
  }
  if (ctx.zoneName) payload.zoneName = String(ctx.zoneName).trim();
  if (ctx.locationName) payload.locationName = String(ctx.locationName).trim();
  if (ctx.eventLabel) payload.eventLabel = String(ctx.eventLabel).trim();

  safeEmit("people-counting:access-control:event", payload, {
    logMessage: payload.eventCameraDeviceId
      ? `門禁事件（攝影機 ${payload.eventCameraDeviceId}）`
      : "門禁事件已寫入",
  });
}

/** 營運事件寫入後推送；首頁／營運事件頁監聽後即時更新 */
function emitOperationalEventNew(data) {
  safeEmit(
    "operational-event:new",
    {
      id: data.id,
      source: data.source,
      event_kind: data.event_kind,
      message: data.message,
      created_at: data.created_at,
      timestamp: new Date().toISOString(),
    },
    { logMessage: `營運事件 ID: ${data.id}` },
  );
}

/** 人流統計重置後推送，前端可立即刷新重置地點 */
function emitPeopleCountingStatsReset(data) {
  safeEmit(
    "people-counting:stats-reset",
    {
      ...(data || {}),
      source: "people_counting",
      timestamp: new Date().toISOString(),
    },
    { logMessage: "人流統計已重置" },
  );
}

/** 攝影機 PeopleCounting 事件寫入後推送，前端人流統計頁監聽並重新載入 */
function emitIsapiPeopleCountingEvent(data) {
  safeEmit(
    "people-counting:isapi-camera:event",
    {
      ...(data || {}),
      source: "isapi_camera",
      timestamp: new Date().toISOString(),
    },
    { logMessage: "攝影機人流事件已寫入" },
  );
}

/** 攝影機人臉比對（alarmResult）事件寫入後推送 */
function emitIsapiFaceContrastEvent(data) {
  safeEmit(
    "people-counting:isapi-camera:face-contrast",
    {
      ...(data || {}),
      source: "isapi_camera",
      timestamp: new Date().toISOString(),
    },
    { logMessage: "攝影機人臉比對事件已寫入" },
  );
}

/** 梯控 SDK 佈防事件寫入後推送，前端監聽 ladder-sdk:event 並重新載入最新紀錄 */
function emitLadderSdkEvent(data) {
  safeEmit(
    "ladder-sdk:event",
    {
      ...(data || {}),
      source: "ladder_sdk",
      timestamp: new Date().toISOString(),
    },
    { logMessage: "梯控 SDK 事件已寫入" },
  );
}

/** 車輛 ISAPI ANPR／手動開閘後推送；eventCameraDeviceId 有值時前端跳圖 */
function emitVehicleAccessIsapiEvent(data) {
  const ctx = data && typeof data === "object" ? data : {};
  const source = ctx.source === "manual" ? "manual" : "isapi_camera";
  const payload = {
    source,
    timestamp: new Date().toISOString(),
  };

  const locationId =
    ctx.locationId != null && Number.isFinite(Number(ctx.locationId))
      ? Math.trunc(Number(ctx.locationId))
      : null;
  const deviceId =
    ctx.deviceId != null && Number.isFinite(Number(ctx.deviceId))
      ? Math.trunc(Number(ctx.deviceId))
      : null;
  const deviceRole =
    ctx.deviceRole === "entry" || ctx.deviceRole === "exit"
      ? ctx.deviceRole
      : undefined;
  const eventCameraDeviceId =
    ctx.eventCameraDeviceId != null &&
    Number.isFinite(Number(ctx.eventCameraDeviceId)) &&
    Number(ctx.eventCameraDeviceId) > 0
      ? Math.trunc(Number(ctx.eventCameraDeviceId))
      : undefined;

  if (locationId != null) payload.locationId = locationId;
  if (Array.isArray(ctx.locationIds) && ctx.locationIds.length > 0) {
    payload.locationIds = ctx.locationIds
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id) && id > 0)
      .map((id) => Math.trunc(id));
  }
  if (deviceId != null) payload.deviceId = deviceId;
  if (deviceRole) payload.deviceRole = deviceRole;
  if (eventCameraDeviceId != null) {
    payload.eventCameraDeviceId = eventCameraDeviceId;
  }
  if (ctx.zoneName) payload.zoneName = String(ctx.zoneName).trim();
  if (ctx.locationName) payload.locationName = String(ctx.locationName).trim();
  if (ctx.eventLabel) payload.eventLabel = String(ctx.eventLabel).trim();
  if (ctx.eventTime != null && String(ctx.eventTime).trim() !== "") {
    payload.eventTime = ctx.eventTime;
  }

  safeEmit("vehicle-access:isapi-camera:event", payload, {
    logMessage: payload.eventCameraDeviceId
      ? `車輛事件（攝影機 ${payload.eventCameraDeviceId}）`
      : "車輛 ANPR 事件已寫入",
  });
}

function emitPermissionsUpdated(userId) {
  if (!ioInstance || userId == null) return;
  const room = `user:${Number(userId)}`;
  safeEmit(
    "permissions:updated",
    { userId: Number(userId), timestamp: new Date().toISOString() },
    { rooms: [room], logMessage: `permissions:updated user=${userId}` },
  );
}

function emitElevatorRuntimeUpdate(payload) {
  safeEmit("elevator:runtime:update", payload, {
    logMessage: `elevator runtime ${payload?.locationId}`,
  });
}

function emitYscpEvent(type) {
  const eventMap = {
    vehicle_access: "yscp:event:vehicle",
    acs: "yscp:event:acs",
  };
  const eventName = eventMap[type];
  if (!eventName) {
    wsLogger.warn("未知的 YSCP 事件類型，略過推送", {
      event: "ws:yscp:event:unknown",
      type,
    });
    return;
  }

  safeEmit(
    eventName,
    {
      type,
      timestamp: new Date().toISOString(),
    },
    {
      logMessage: `YSCP 事件: ${type}`,
    },
  );
}

function emitEnergyReadingNew(data) {
  const eventData = {
    deviceId: data.deviceId,
    deviceName: data.deviceName,
    recordedAt: data.recordedAt || new Date().toISOString(),
    data: data.data || {},
    online: data.online !== false,
    timestamp: new Date().toISOString(),
  };
  safeEmit("energy:reading:new", eventData, {
    logMessage: `設備 ID: ${data.deviceId}`,
  });
}

/** 火災檢測 TMPA／TMA：觸發 Central 即時串流跳窗（雙圖走 REST／警示紀錄） */
function emitThermalTmaEvent(data) {
  const ctx = data && typeof data === "object" ? data : {};
  safeEmit(
    "thermal:tma:event",
    {
      ...ctx,
      timestamp: new Date().toISOString(),
    },
    { logMessage: `火災檢測 TMA device=${ctx.deviceId || ""}` },
  );
}

function emitPdaScan(data) {
  safeEmit(
    "pda:scan",
    {
      ...data,
      timestamp: new Date().toISOString(),
    },
    { logMessage: `PDA 掃碼 ${data?.device_code || ""}` },
  );
}

module.exports = {
  initializeWebSocket,
  closeWebSocket,
  getIO,
  emitAlertNew,
  emitAlertUpdated,
  emitAlertCount,
  emitAlertDailyRollover,
  emitDeviceStatus,
  emitBatchDeviceStatus,
  emitMonitoringSnapshotUpdated,
  emitDeviceCreated,
  emitDeviceUpdated,
  emitDeviceDeleted,
  emitEnvironmentReading,
  emitEnergyReadingNew,
  emitIsapiAccessEvent,
  emitOperationalEventNew,
  emitPeopleCountingStatsReset,
  emitIsapiPeopleCountingEvent,
  emitIsapiFaceContrastEvent,
  emitLadderSdkEvent,
  emitElevatorRuntimeUpdate,
  emitVehicleAccessIsapiEvent,
  emitThermalTmaEvent,
  emitYscpEvent,
  emitPermissionsUpdated,
  emitPdaScan,
};
