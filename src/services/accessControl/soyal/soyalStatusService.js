/**
 * 701 狀態查詢：多主機輪詢快照＋地點 soyal 對應。
 */

const db = require("../../../database/db");
const soyalConfigService = require("./soyalConfigService");
const soyalPollerService = require("./soyalPollerService");
const { extractEnabledSoyalMapping } = require("./soyalMappingUtils");

const parseSystemConfig = (raw) => {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
};

const pickBankPoints = (nodeSnap, ioBank) => {
  const empty = {
    door: null,
    doorRelay: null,
    alarming: null,
    bank: ioBank,
    available: false,
  };
  if (!nodeSnap?.io) return empty;
  const bank = ioBank === "WG" ? nodeSnap.io.wg : nodeSnap.io.main;
  if (!bank) return empty;
  return {
    door: bank.door ?? null,
    doorRelay: bank.doorRelay ?? null,
    alarming: bank.alarming ?? null,
    bank: ioBank,
    available: true,
    stale: Boolean(nodeSnap.io.stale || nodeSnap.stale),
  };
};

const resolveStationState = (host, nodeSnap) => {
  if (!host?.reachable || host.quality === "error") return "comm_error";
  if (!nodeSnap) return "unknown";
  if (nodeSnap.stale) return "stale";
  if (nodeSnap.online === true) return "online";
  if (nodeSnap.online === false) return "offline";
  return "unknown";
};

const listLocationMappings = async () => {
  const rows = await db.query(
    `SELECT l.id AS location_id, l.name AS location_name,
            ls.system_config
     FROM active_locations l
     INNER JOIN active_location_systems ls
       ON ls.location_id = l.id AND ls.system_type = 'people_counting'
     ORDER BY l.id ASC`,
  );

  const out = [];
  for (const row of rows || []) {
    const cfg = parseSystemConfig(row.system_config);
    const mapping = extractEnabledSoyalMapping(cfg);
    if (!mapping) continue;
    out.push({
      locationId: row.location_id,
      locationName: row.location_name,
      mapping,
      entryDeviceId: Number(cfg.entry_soyal_device_id) || null,
      exitDeviceId: Number(cfg.exit_soyal_device_id) || null,
    });
  }
  return out;
};

const buildStatus = async () => {
  const config = await soyalConfigService.getConfig();
  const all = soyalPollerService.getAllSnapshots();
  const snapshot = soyalPollerService.getSnapshot();
  const mappings = await listLocationMappings();

  const findNode = (deviceId, area, node) => {
    const key = soyalPollerService.nodeKey(area, node);
    if (deviceId && all[deviceId]) {
      const hit = (all[deviceId].nodes || []).find(
        (n) => soyalPollerService.nodeKey(n.area, n.node) === key,
      );
      return { node: hit || null, host: all[deviceId].host };
    }
    for (const snap of Object.values(all)) {
      const hit = (snap.nodes || []).find(
        (n) => soyalPollerService.nodeKey(n.area, n.node) === key,
      );
      if (hit) return { node: hit, host: snap.host };
    }
    const legacy = (snapshot.nodes || []).find(
      (n) => soyalPollerService.nodeKey(n.area, n.node) === key,
    );
    return legacy ? { node: legacy, host: snapshot.host } : null;
  };

  const locations = mappings.map((item) => {
    const deviceId = item.entryDeviceId || item.mapping.deviceId || null;
    const found = findNode(deviceId, item.mapping.area, item.mapping.node);
    const nodeSnap = found?.node || null;
    const host = found?.host || (deviceId && all[deviceId]?.host) || snapshot.host;
    return {
      locationId: item.locationId,
      locationName: item.locationName,
      deviceId,
      area: item.mapping.area,
      node: item.mapping.node,
      door: item.mapping.door,
      ioBank: item.mapping.ioBank,
      stationState: resolveStationState(host, nodeSnap),
      polled: nodeSnap?.polled ?? null,
      online: nodeSnap?.online ?? null,
      stale: Boolean(nodeSnap?.stale || host?.stale),
      ctlCode: nodeSnap?.ctlCode ?? null,
      netFamily: nodeSnap?.netFamily ?? null,
      points: pickBankPoints(nodeSnap, item.mapping.ioBank),
      updatedAt: nodeSnap?.updatedAt || snapshot.updatedAt,
    };
  });

  return {
    config: soyalConfigService.toPublicConfig(config),
    host: snapshot.host,
    nodes: snapshot.nodes,
    devices: Object.entries(all).map(([id, snap]) => ({
      deviceId: Number(id),
      host: snap.host,
      nodes: snap.nodes,
      updatedAt: snap.updatedAt,
    })),
    locations,
    updatedAt: snapshot.updatedAt,
  };
};

module.exports = {
  buildStatus,
  listLocationMappings,
};
