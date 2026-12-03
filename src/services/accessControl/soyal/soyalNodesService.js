/**
 * 701 虛擬站號／門點列表（對齊 NVR channels；不建子設備）。
 */

const C = require("../../../utils/apiErrorCodes");
const { throwApiError } = require("../../../utils/apiErrors");
const soyalConfigService = require("./soyalConfigService");
const soyalPollerService = require("./soyalPollerService");

const listNodes = async (deviceId) => {
  const id = Number(deviceId);
  if (!Number.isFinite(id) || id <= 0) {
    throwApiError(C.VALIDATION_CUSTOM, "設備 ID 無效", { statusCode: 400 });
  }

  const config = await soyalConfigService.getDeviceConfigById(id);
  if (!config) {
    throwApiError(C.VALIDATION_CUSTOM, "非 701ServerSQL 設備或設備不存在", {
      statusCode: 404,
    });
  }

  let snapshot = soyalPollerService.getSnapshot(id);
  const needsFresh =
    !snapshot?.updatedAt ||
    !Array.isArray(snapshot.nodes) ||
    snapshot.nodes.length === 0 ||
    snapshot.host?.quality !== soyalPollerService.QUALITY.OK;

  if (needsFresh && config.host && config.loginUser) {
    try {
      snapshot = await soyalPollerService.runOnce(config, {
        includeServerInfo: true,
      });
    } catch (err) {
      // 仍回傳既有快照／空列表
      snapshot = soyalPollerService.getSnapshot(id);
      return {
        device_id: id,
        device_name: config.deviceName,
        host: snapshot.host,
        nodes: Array.isArray(snapshot.nodes) ? snapshot.nodes : [],
        error: err?.message || String(err),
        updated_at: snapshot.updatedAt,
      };
    }
  }

  const nodes = (snapshot.nodes || []).map((n) => ({
    area: n.area,
    node: n.node,
    online: n.online === true,
    polled: n.polled ?? null,
    stale: Boolean(n.stale),
    ctlCode: n.ctlCode ?? null,
    netFamily: n.netFamily ?? null,
    main: n.io?.main
      ? {
          door: n.io.main.door ?? null,
          doorRelay: n.io.main.doorRelay ?? null,
          alarming: n.io.main.alarming ?? null,
        }
      : null,
    wg: n.io?.wg
      ? {
          door: n.io.wg.door ?? null,
          doorRelay: n.io.wg.doorRelay ?? null,
          alarming: n.io.wg.alarming ?? null,
        }
      : null,
    updatedAt: n.updatedAt || snapshot.updatedAt,
  }));

  return {
    device_id: id,
    device_name: config.deviceName,
    host: snapshot.host,
    nodes,
    updated_at: snapshot.updatedAt,
  };
};

module.exports = {
  listNodes,
};
