// 設備相關共用工具函數

const db = require("../database/db");
const { deviceConfigInvalid } = require("./deviceErrors");
const {
  validateAndNormalizeIoModules,
} = require("../services/devices/modbusIoModules");

/**
 * 解析 JSON 配置（處理字串或物件格式）
 */
const parseConfig = (config) => {
  if (!config) return null;
  return typeof config === "string" ? JSON.parse(config) : config;
};

/**
 * 序列化配置為 JSON 字串
 */
const stringifyConfig = (config) => {
  if (!config) return null;
  return typeof config === "string" ? config : JSON.stringify(config);
};

/**
 * 驗證設備配置
 */
const validateDeviceConfig = (config, typeCode) => {
  if (!config || typeof config !== "object") {
    deviceConfigInvalid("config 必須是有效的 JSON 物件");
  }

  if (config.type !== typeCode) {
    deviceConfigInvalid(`config.type 必須為 "${typeCode}"`);
  }

  switch (typeCode) {
    case "controller":
      if (!config.host || typeof config.host !== "string") {
        deviceConfigInvalid("controller 類型需要 host (string)");
      }
      if (config.protocol === "hcnet_sdk") {
        if (!config.username || typeof config.username !== "string") {
          deviceConfigInvalid("controller (hcnet_sdk) 需要 username (string)");
        }
        if (!config.password || typeof config.password !== "string") {
          deviceConfigInvalid("controller (hcnet_sdk) 需要 password (string)");
        }
        if (config.port !== undefined && config.port !== null) {
          const sdkPort = Number(config.port);
          if (Number.isNaN(sdkPort) || sdkPort < 1 || sdkPort > 65535) {
            deviceConfigInvalid(
              "controller (hcnet_sdk) 的 port 須為 1–65535（SDK 埠，預設 8000）",
            );
          }
        }
        break;
      }
      if (config.port !== undefined && typeof config.port !== "number") {
        deviceConfigInvalid("controller 類型的 port 必須是數字");
      }
      if (config.unitId !== undefined && typeof config.unitId !== "number") {
        deviceConfigInvalid("controller 類型的 unitId 必須是數字");
      }
      validateAndNormalizeIoModules(config, deviceConfigInvalid);
      break;

    case "camera": {
      const isNvr = config.is_nvr === true;
      config.is_nvr = isNvr;

      if (isNvr) {
        const host =
          config.host && typeof config.host === "string" ? config.host.trim() : "";
        if (!host) {
          deviceConfigInvalid("NVR 攝影機需要 host (string)");
        }
        config.host = host;

        const username =
          config.username && typeof config.username === "string"
            ? config.username.trim()
            : "";
        if (!username) {
          deviceConfigInvalid("NVR 攝影機需要 username (string)");
        }
        config.username = username;

        const password =
          config.password != null && typeof config.password === "string"
            ? config.password
            : "";
        if (!password) {
          deviceConfigInvalid("NVR 攝影機需要 password (string)");
        }
        config.password = password;

        // ISAPI HTTP 埠（Digest）
        let port = 80;
        if (config.port !== undefined && config.port !== null && config.port !== "") {
          port = Number(config.port);
          if (Number.isNaN(port) || port < 1 || port > 65535) {
            deviceConfigInvalid("NVR 的 port 必須為 1–65535 的數字（ISAPI HTTP 埠）");
          }
        }
        config.port = port;

        // 組裝即時 RTSP 用
        let rtspPort = 554;
        if (
          config.rtsp_port !== undefined &&
          config.rtsp_port !== null &&
          config.rtsp_port !== ""
        ) {
          rtspPort = Number(config.rtsp_port);
          if (Number.isNaN(rtspPort) || rtspPort < 1 || rtspPort > 65535) {
            deviceConfigInvalid("NVR 的 rtsp_port 必須為 1–65535 的數字");
          }
        }
        config.rtsp_port = rtspPort;

        delete config.web_url;
        delete config.use_https;
        delete config.rtsp_url;
        delete config.nvr_device_id;
        delete config.nvr_channel;
        break;
      }

      const rtspUrl =
        config.rtsp_url && typeof config.rtsp_url === "string"
          ? config.rtsp_url.trim()
          : "";
      if (!rtspUrl || !rtspUrl.toLowerCase().startsWith("rtsp://")) {
        deviceConfigInvalid(
          "camera 類型需要 rtsp_url (string)，且需以 rtsp:// 開頭，例如 rtsp://admin:xxx@192.168.2.102:554/Streaming/Channels/102",
        );
      }
      if (config.port !== undefined && config.port !== null) {
        const p = Number(config.port);
        if (Number.isNaN(p) || p < 1 || p > 65535) {
          deviceConfigInvalid("camera 類型的 port 必須為 1–65535 的數字");
        }
      }
      // 虛擬通道模型：串流機不再掛載 NVR
      delete config.nvr_device_id;
      delete config.nvr_channel;
      delete config.web_url;
      delete config.use_https;
      break;
    }

    case "sensor":
      if (
        !config.protocol ||
        !["modbus", "http", "mqtt"].includes(config.protocol)
      ) {
        deviceConfigInvalid("sensor 類型需要 protocol (modbus, http, 或 mqtt)");
      }
      if (config.protocol === "modbus") {
        if (!config.host || typeof config.host !== "string") {
          deviceConfigInvalid("sensor (modbus) 需要 host (string)");
        }
        if (
          config.port !== undefined &&
          config.port !== null &&
          (typeof config.port !== "number" || config.port < 1 || config.port > 65535)
        ) {
          deviceConfigInvalid("sensor (modbus) 的 port 須為 1-65535 的數字");
        }
        if (
          config.unitId !== undefined &&
          config.unitId !== null &&
          (typeof config.unitId !== "number" ||
            config.unitId < 1 ||
            config.unitId > 255)
        ) {
          deviceConfigInvalid(
            "sensor (modbus) 類型的 unitId 必須是 1-255 的數字",
          );
        }
      } else if (config.protocol === "http") {
        if (!config.api_endpoint || typeof config.api_endpoint !== "string") {
          deviceConfigInvalid("sensor (http) 需要 api_endpoint (string)");
        }
      } else if (config.protocol === "mqtt") {
        if (
          !config.connection_string ||
          typeof config.connection_string !== "string"
        ) {
          deviceConfigInvalid("sensor (mqtt) 需要 connection_string (string)");
        }
      }
      if (config.energy_usage_system != null && config.energy_usage_system !== "") {
        const {
          isValidEnergyUsageSystemKey,
        } = require("../constants/energyUsageSystemCatalog");
        if (!isValidEnergyUsageSystemKey(config.energy_usage_system)) {
          deviceConfigInvalid(
            "sensor 的 energy_usage_system 須為有效用途系統 key（hvac/lighting/elevator/other）",
          );
        }
      }
      break;

    case "access_control": {
      const isSoyal = config.is_soyal_link === true;
      if (!config.host || typeof config.host !== "string") {
        deviceConfigInvalid("access_control 類型需要 host (string)");
      }
      if (config.port !== undefined && config.port !== null) {
        const p = Number(config.port);
        if (Number.isNaN(p) || p < 1 || p > 65535) {
          deviceConfigInvalid(
            "access_control 類型的 port 必須為 1–65535 的數字",
          );
        }
      }
      if (isSoyal) {
        config.is_soyal_link = true;
        const login =
          (typeof config.loginUser === "string" && config.loginUser.trim()) ||
          (typeof config.username === "string" && config.username.trim()) ||
          "";
        if (!login) {
          deviceConfigInvalid("701ServerSQL 需要登入帳號 (loginUser／username)");
        }
        config.username = login;
        config.loginUser = login;
        if (config.password == null || config.password === "") {
          config.password = "";
        }
        const area = Number(config.area);
        config.area = Number.isFinite(area) ? Math.trunc(area) : 0;
        let nodeStart = Number(config.nodeStart ?? config.node_start);
        if (!Number.isFinite(nodeStart) || nodeStart < 1) nodeStart = 1;
        let nodeEnd = Number(config.nodeEnd ?? config.node_end);
        if (!Number.isFinite(nodeEnd) || nodeEnd < nodeStart) nodeEnd = nodeStart;
        config.nodeStart = Math.min(254, Math.trunc(nodeStart));
        config.nodeEnd = Math.min(254, Math.trunc(nodeEnd));
        if (config.port == null) config.port = 1631;
        break;
      }
      if (!config.username || typeof config.username !== "string") {
        deviceConfigInvalid("access_control 類型需要 username (string)");
      }
      if (!config.password || typeof config.password !== "string") {
        deviceConfigInvalid("access_control 類型需要 password (string)");
      }
      break;
    }

    case "video_intercom": {
      const unitType = String(config.unitType || "").trim();
      if (!["manage", "indoor", "outdoor"].includes(unitType)) {
        deviceConfigInvalid(
          "video_intercom 型號需設定 unitType（manage｜indoor｜outdoor）",
        );
      }
      if (!config.host || typeof config.host !== "string") {
        deviceConfigInvalid("video_intercom 類型需要 host (string)");
      }
      if (!config.username || typeof config.username !== "string") {
        deviceConfigInvalid("video_intercom 類型需要 username (string)");
      }
      if (!config.password || typeof config.password !== "string") {
        deviceConfigInvalid("video_intercom 類型需要 password (string)");
      }
      if (config.port !== undefined && config.port !== null) {
        const p = Number(config.port);
        if (Number.isNaN(p) || p < 1 || p > 65535) {
          deviceConfigInvalid(
            "video_intercom 類型的 port 必須為 1–65535 的數字",
          );
        }
      }
      if (unitType === "indoor") {
        const voip = String(config.voipNumber || "").trim();
        if (!voip) {
          deviceConfigInvalid("video_intercom 室內機需要 voipNumber");
        }
        const sipPort =
          config.sipPort === undefined || config.sipPort === null
            ? 5060
            : Number(config.sipPort);
        if (Number.isNaN(sipPort) || sipPort < 1 || sipPort > 65535) {
          deviceConfigInvalid(
            "video_intercom 的 sipPort 必須為 1–65535 的數字",
          );
        }
      }
      break;
    }

    default:
      deviceConfigInvalid(`未知的設備類型: ${typeCode}`);
  }
};

/**
 * 驗證 logging 配置
 */
const validateLoggingConfig = (config) => {
  if (!config || typeof config !== "object") {
    return { valid: false, error: "logging 配置必須是物件" };
  }

  if (config.enabled !== undefined && typeof config.enabled !== "boolean") {
    return { valid: false, error: "logging.enabled 必須是布林值" };
  }

  if (config.interval !== undefined) {
    if (typeof config.interval !== "number" || config.interval < 1) {
      return { valid: false, error: "logging.interval 必須是大於 0 的數字" };
    }
  }

  if (config.values !== undefined) {
    if (!Array.isArray(config.values)) {
      return { valid: false, error: "logging.values 必須是陣列" };
    }

    for (const value of config.values) {
      if (!value.name || typeof value.name !== "string") {
        return { valid: false, error: "logging.values[].name 必須是字串" };
      }
      if (
        !["holding", "input", "coil", "discrete"].includes(value.register_type)
      ) {
        return {
          valid: false,
          error: `無效的暫存器類型: ${value.register_type}`,
        };
      }
      if (typeof value.address !== "number" || value.address < 0) {
        return {
          valid: false,
          error: "logging.values[].address 必須是非負整數",
        };
      }
      if (
        value.length !== undefined &&
        (typeof value.length !== "number" || value.length < 1)
      ) {
        return {
          valid: false,
          error: "logging.values[].length 必須是大於 0 的數字",
        };
      }
      if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
        return { valid: false, error: "logging.values[].enabled 必須是布林值" };
      }
      if (value.conversion !== undefined) {
        if (typeof value.conversion !== "object") {
          return {
            valid: false,
            error: "logging.values[].conversion 必須是物件",
          };
        }
        if (
          value.conversion.formula !== undefined &&
          typeof value.conversion.formula !== "string"
        ) {
          return {
            valid: false,
            error: "logging.values[].conversion.formula 必須是字串",
          };
        }
        if (
          value.conversion.unit !== undefined &&
          typeof value.conversion.unit !== "string"
        ) {
          return {
            valid: false,
            error: "logging.values[].conversion.unit 必須是字串",
          };
        }
        if (
          value.conversion.scale !== undefined &&
          typeof value.conversion.scale !== "number"
        ) {
          return {
            valid: false,
            error: "logging.values[].conversion.scale 必須是數字",
          };
        }
        if (
          value.conversion.offset !== undefined &&
          typeof value.conversion.offset !== "number"
        ) {
          return {
            valid: false,
            error: "logging.values[].conversion.offset 必須是數字",
          };
        }
      }
    }
  }

  return { valid: true };
};

const isHcnetSdkController = (deviceConfig, modelConfig) =>
  String(deviceConfig?.protocol || modelConfig?.protocol || "")
    .trim()
    .toLowerCase() === "hcnet_sdk";

const ensureControllerHcnetProtocol = (config, modelConfig) => {
  if (isHcnetSdkController(config, modelConfig)) {
    config.protocol = "hcnet_sdk";
  }
};

const resolveHcnetSdkPort = (deviceConfig, modelPort, fallbackPort = 8000) => {
  const devicePort = Number(deviceConfig?.port);
  if (Number.isFinite(devicePort) && devicePort > 0) return devicePort;
  const inheritedPort = Number(modelPort);
  if (Number.isFinite(inheritedPort) && inheritedPort > 0) return inheritedPort;
  return fallbackPort;
};

/** 批次查詢設備顯示名稱（id → name） */
const getDeviceNameByIds = async (deviceIds, query = db.query) => {
  const ids = [
    ...new Set(
      (deviceIds || [])
        .map((x) => Number(x))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  ];
  if (ids.length === 0) return new Map();
  const rows = await query(
    "SELECT id, name FROM active_devices WHERE id = ANY(?::int[])",
    [ids.map((x) => Math.trunc(x))],
  );
  const map = new Map();
  for (const r of rows || []) {
    const id = Number(r?.id);
    const name = r?.name != null ? String(r.name).trim() : "";
    if (!Number.isFinite(id) || !name) continue;
    map.set(id, name);
  }
  return map;
};

/**
 * 正規化設備 host：去掉 scheme／port，只留主機名或 IP（連線／對講診斷用；事件歸戶請用 device_id）
 * @param {unknown} host
 * @returns {string}
 */
function normalizeDeviceHost(host) {
  if (!host || typeof host !== "string") return "";
  const trimmed = host.trim();
  if (!trimmed) return "";
  const m = trimmed.match(/^(?:https?:\/\/)?([^:/]+)/i);
  return m ? m[1] : trimmed;
}

module.exports = {
  parseConfig,
  stringifyConfig,
  validateDeviceConfig,
  validateLoggingConfig,
  isHcnetSdkController,
  ensureControllerHcnetProtocol,
  resolveHcnetSdkPort,
  getDeviceNameByIds,
  normalizeDeviceHost,
};
