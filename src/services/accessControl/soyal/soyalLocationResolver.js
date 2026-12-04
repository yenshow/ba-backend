/**
 * 依 701 主機＋Area／站／門對應 people_counting data_source=soyal 地點與進出方向
 */

const db = require("../../../database/db");
const {
  soyalEndpointKey,
  toApiSoyalBindings,
} = require("./soyalMappingUtils");

const CACHE_TTL_MS = 5000;
let cache = { at: 0, rows: [] };

const loadSoyalLocationBindings = async ({ force = false } = {}) => {
  const now = Date.now();
  if (!force && cache.rows.length && now - cache.at < CACHE_TTL_MS) {
    return cache.rows;
  }
  const rows = await db.query(
    `SELECT ls.id AS system_id, ls.location_id, ls.system_config,
            l.name AS location_name, z.name AS zone_name
     FROM active_location_systems ls
     JOIN active_locations l ON l.id = ls.location_id
     LEFT JOIN active_zones z ON z.id = l.zone_id
     WHERE ls.system_type = 'people_counting'
       AND COALESCE(ls.system_config->>'data_source', '') = 'soyal'`,
  );
  const out = [];
  for (const row of rows || []) {
    const cfg =
      row.system_config && typeof row.system_config === "object"
        ? row.system_config
        : {};
    const api = toApiSoyalBindings(cfg);
    const locationId = Number(row.location_id);
    const base = {
      systemId: Number(row.system_id),
      locationId,
      locationName: row.location_name != null ? String(row.location_name) : "",
      zoneName: row.zone_name != null ? String(row.zone_name) : "",
      systemConfig: cfg,
    };
    if (api.entrySoyalDeviceId && api.entrySoyalNode >= 1) {
      out.push({
        ...base,
        role: "entry",
        deviceId: api.entrySoyalDeviceId,
        area: api.entrySoyalArea,
        node: api.entrySoyalNode,
        door: api.entrySoyalDoor,
        key: soyalEndpointKey({
          deviceId: api.entrySoyalDeviceId,
          area: api.entrySoyalArea,
          node: api.entrySoyalNode,
          door: api.entrySoyalDoor,
        }),
      });
    }
    if (api.exitSoyalDeviceId && api.exitSoyalNode >= 1) {
      out.push({
        ...base,
        role: "exit",
        deviceId: api.exitSoyalDeviceId,
        area: api.exitSoyalArea,
        node: api.exitSoyalNode,
        door: api.exitSoyalDoor,
        key: soyalEndpointKey({
          deviceId: api.exitSoyalDeviceId,
          area: api.exitSoyalArea,
          node: api.exitSoyalNode,
          door: api.exitSoyalDoor,
        }),
      });
    }
  }
  cache = { at: now, rows: out };
  return out;
};

const resolveSoyalPlace = async ({ deviceId, area, node, door }) => {
  const key = soyalEndpointKey({ deviceId, area, node, door });
  const rows = await loadSoyalLocationBindings();
  const hit = rows.find((r) => r.key === key && r.deviceId === Number(deviceId));
  if (!hit) return null;
  return {
    locationId: hit.locationId,
    locationName: hit.locationName,
    zoneName: hit.zoneName,
    deviceRole: hit.role,
    systemId: hit.systemId,
    systemConfig: hit.systemConfig,
  };
};

/** 依 701 主機 IP 反查設備（允許來源篩選／事件 device_id） */
const findSoyalDeviceByHost = async (remoteIp) => {
  const ip = String(remoteIp || "")
    .replace(/^::ffff:/i, "")
    .trim();
  if (!ip) return null;
  const rows = await db.query(
    `SELECT id, name, config
     FROM active_devices
     WHERE type_code = 'access_control'
       AND (
         COALESCE(config->>'host', '') = ?
         OR COALESCE(config->>'host', '') = ?
       )
     ORDER BY id ASC
     LIMIT 1`,
    [ip, `::ffff:${ip}`],
  );
  const row = rows?.[0];
  if (!row) return null;
  const cfg =
    row.config && typeof row.config === "object"
      ? row.config
      : (() => {
          try {
            return JSON.parse(row.config || "{}");
          } catch {
            return {};
          }
        })();
  return {
    deviceId: Number(row.id),
    deviceName: row.name != null ? String(row.name) : "",
    host: String(cfg.host || ip).trim(),
  };
};

const invalidateSoyalLocationCache = () => {
  cache = { at: 0, rows: [] };
};

module.exports = {
  loadSoyalLocationBindings,
  resolveSoyalPlace,
  findSoyalDeviceByHost,
  invalidateSoyalLocationCache,
};
