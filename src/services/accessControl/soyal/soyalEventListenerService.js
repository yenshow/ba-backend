/**
 * 701 LOG_BYPASS TCP listener：收 100-byte → 入庫 → ACK 0x37
 */

const net = require("net");
const logger = require("../../../utils/logger").createLogger("soyalEventListener");
const config = require("../../../config");
const licenseService = require("../../license/licenseService");
const soyalConfigService = require("./soyalConfigService");
const { persistSoyalEventPacket } = require("./soyalEventPersistence");
const { findSoyalDeviceByHost } = require("./soyalLocationResolver");

const ACK = 0x37;
const PACKET_LEN = 100;

let server = null;
let running = false;

/** 每連線一個 reader：保留粘包剩餘位元組，避免丟幀 */
const createPacketReader = (socket) => {
  let pending = Buffer.alloc(0);
  let needed = 0;
  let resolveRead = null;
  let rejectRead = null;

  const fail = (err) => {
    const reject = rejectRead;
    resolveRead = null;
    rejectRead = null;
    needed = 0;
    if (reject) reject(err);
  };

  const tryFulfill = () => {
    if (!resolveRead || pending.length < needed) return;
    const out = pending.subarray(0, needed);
    pending = pending.subarray(needed);
    const resolve = resolveRead;
    resolveRead = null;
    rejectRead = null;
    needed = 0;
    resolve(out);
  };

  socket.on("data", (buf) => {
    pending = Buffer.concat([pending, buf]);
    tryFulfill();
  });
  socket.on("error", (err) => fail(err));
  socket.on("close", () =>
    fail(new Error("連線在讀取 701 事件封包前關閉")),
  );

  return {
    readExact(length) {
      return new Promise((resolve, reject) => {
        if (resolveRead) {
          reject(new Error("701 事件讀取重入"));
          return;
        }
        needed = length;
        resolveRead = resolve;
        rejectRead = reject;
        tryFulfill();
      });
    },
  };
};

const isAllowedRemote = async (remoteIp) => {
  const configs = await soyalConfigService.listEnabledSoyalLinkConfigs();
  if (!configs.length) return false;
  const ip = String(remoteIp || "")
    .replace(/^::ffff:/i, "")
    .trim();
  const hosts = new Set(
    configs.map((c) => String(c.host || "").trim()).filter(Boolean),
  );
  if (hosts.has(ip)) return true;
  // 允許 701 主機連入；若 NAT／代理則再以設備表反查
  const device = await findSoyalDeviceByHost(ip);
  return Boolean(device);
};

const handleClient = async (socket) => {
  const remoteIp = socket.remoteAddress || "";
  try {
    if (!(await isAllowedRemote(remoteIp))) {
      logger.warn("拒絕未授權的 701 事件來源", { remoteIp });
      socket.destroy();
      return;
    }
    const reader = createPacketReader(socket);
    while (running && !socket.destroyed) {
      const packet = await reader.readExact(PACKET_LEN);
      try {
        await persistSoyalEventPacket({ packet, remoteIp });
        socket.write(Buffer.from([ACK]));
      } catch (error) {
        // 交易失敗不 ACK，讓 701 重送
        logger.warn("701 事件處理失敗（不 ACK）", {
          remoteIp,
          error: error?.message || String(error),
        });
        break;
      }
    }
  } catch (error) {
    if (running) {
      logger.debug("701 事件連線結束", {
        remoteIp,
        error: error?.message || String(error),
      });
    }
  } finally {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  }
};

const start = async () => {
  if (running && server) return { already_running: true };
  const cfg = config.soyalEvents || {};
  if (cfg.listenerEnabled === false) {
    return { armed: false, reason: "disabled" };
  }
  const host = String(cfg.listenHost || "0.0.0.0").trim() || "0.0.0.0";
  const port = Number(cfg.listenPort) || 8033;

  await new Promise((resolve, reject) => {
    const s = net.createServer((socket) => {
      socket.setTimeout(120000);
      void handleClient(socket);
    });
    s.on("error", reject);
    s.listen(port, host, () => {
      server = s;
      running = true;
      logger.info("701 LOG_BYPASS listener 已啟動", { host, port });
      resolve();
    });
  });
  return { armed: true, host, port };
};

const stop = async () => {
  const wasRunning = Boolean(server) || running;
  running = false;
  const s = server;
  server = null;
  if (!s) return;
  await new Promise((resolve) => {
    s.close(() => resolve());
    setTimeout(resolve, 1500);
  });
  if (wasRunning) {
    logger.info("701 LOG_BYPASS listener 已停止");
  }
};

const reconcile = async ({ licensedFeatures } = {}) => {
  const features =
    licensedFeatures ?? (await licenseService.getEffectiveLicensedFeatures());
  const licensed = licenseService.hasLicensedFeature(
    features,
    "people_counting",
  );
  const cfg = config.soyalEvents || {};
  const enabled = cfg.listenerEnabled !== false;
  const devices = licensed
    ? await soyalConfigService.listEnabledSoyalLinkConfigs()
    : [];
  if (!licensed || !enabled || devices.length === 0) {
    await stop();
    return {
      armed: false,
      enabled,
      licensed,
      deviceCount: devices.length,
    };
  }
  await start();
  return {
    armed: true,
    enabled: true,
    licensed: true,
    deviceCount: devices.length,
    port: Number(cfg.listenPort) || 8033,
  };
};

module.exports = {
  start,
  stop,
  reconcile,
};
