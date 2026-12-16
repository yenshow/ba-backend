/**
 * 測溫（TMPA／TMA）事件落地：雙圖、isapi_thermal_alarm_events、fire 警報。
 * 結案：eventState=inactive，或使用者忽視（忽視後再 active 會 reactivate）。
 */
const db = require("../../database/db");
const logger = require("../../utils/logger").createLogger("ISAPI Thermal");
const { writeIsapiUploadPicture } = require("../../utils/isapiUploadPicture");
const alertService = require("../alerts/alertService");
const alertRuleService = require("../alerts/alertRuleService");
const operationalEventService = require("../operationalEvents/operationalEventService");
const websocketService = require("../websocket/websocketService");
const licenseService = require("../license/licenseService");
const {
  getCachedEffectiveFeatures,
  hasCachedLicensedFeature,
} = require("../license/effectiveFeaturesCache");

const formatTemp = (value) =>
  value == null || Number.isNaN(Number(value)) ? "—" : Number(value).toFixed(1);

const dimensionKeyFor = (deviceId, regionId) =>
  `tma:${deviceId}:${regionId == null ? 0 : regionId}`;

async function resolveThermalAlertsForDevice(sourceId, deviceId, reason) {
  const prefix = `tma:${deviceId}:`;
  const rows = await db.query(
    `
      SELECT DISTINCT dimension_key
      FROM alerts
      WHERE source = ?
        AND source_id = ?
        AND alert_type = ?
        AND status = 'active'::alert_status
        AND dimension_key LIKE ?
    `,
    [
      alertService.ALERT_SOURCES.FIRE,
      sourceId,
      alertService.ALERT_TYPES.THRESHOLD,
      `${prefix}%`,
    ],
  );
  for (const row of rows || []) {
    const dimensionKey = String(row.dimension_key || "").trim();
    if (!dimensionKey) continue;
    try {
      await alertService.updateAlertStatus(
        sourceId,
        alertService.ALERT_SOURCES.FIRE,
        alertService.ALERT_TYPES.THRESHOLD,
        alertService.ALERT_STATUS.RESOLVED,
        null,
        { dimensionKey, reason },
      );
    } catch (error) {
      if (String(error?.message || "").includes("未找到可更新的警報")) continue;
      logger.warn("[ISAPI Thermal] 設備維度結案失敗", {
        sourceId,
        deviceId,
        dimensionKey,
        error: error?.message || String(error),
      });
    }
  }
}

const eventTimeOrNow = (value) => {
  const raw = String(value || "").trim();
  if (!raw) return new Date().toISOString();
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? new Date().toISOString() : new Date(ms).toISOString();
};

async function isFireLicensed() {
  if (hasCachedLicensedFeature("fire")) return true;
  const cached = getCachedEffectiveFeatures();
  if (cached.length > 0) return false;
  const features = await licenseService.getEffectiveLicensedFeatures();
  return Array.isArray(features) && features.includes("fire");
}

async function loadDeviceRow(deviceId) {
  const rows = await db.query(
    `SELECT id, name, config->>'host' AS host FROM devices WHERE id = ? LIMIT 1`,
    [deviceId],
  );
  return rows?.[0] || null;
}

async function loadFirePlace(deviceId) {
  const rows = await db.query(
    `
      SELECT
        ls.id AS system_id,
        l.id AS location_id,
        l.name AS location_name,
        z.id AS zone_id,
        z.name AS zone_name
      FROM active_location_systems ls
      INNER JOIN active_locations l ON l.id = ls.location_id
      INNER JOIN active_zones z ON z.id = l.zone_id
      WHERE ls.system_type = 'fire'
        AND ls.system_config->>'cameraDeviceId' = ?
      ORDER BY ls.id ASC
      LIMIT 1
    `,
    [String(deviceId)],
  );
  const row = rows?.[0];
  if (!row) {
    return {
      systemId: null,
      locationId: null,
      locationName: "",
      zoneId: null,
      zoneName: "",
    };
  }
  return {
    systemId: Number(row.system_id),
    locationId: Number(row.location_id),
    locationName: row.location_name || "",
    zoneId: Number(row.zone_id),
    zoneName: row.zone_name || "",
  };
}

async function resolveFireRuleId(place) {
  const rows = await db.query(
    `
      SELECT *
      FROM active_alert_rules
      WHERE source = 'fire'
        AND alert_type = 'threshold'
        AND enabled = TRUE
    `,
    [],
  );
  const scope = place.systemId
    ? {
        systemId: place.systemId,
        locationId: place.locationId,
        zoneId: place.zoneId,
      }
    : null;
  const candidates = (rows || []).filter((rule) => {
    if (!scope) return !String(rule.target_type || "").trim();
    return alertRuleService.ruleAppliesToScope(rule, scope);
  });
  if (candidates.length === 0) return null;
  candidates.sort(alertRuleService.compareRulesBySpecificity);
  return candidates[0].id || null;
}

function buildMessage(deviceName, parsed) {
  const name = String(deviceName || "").trim() || "火災檢測";
  const region = parsed.regionId == null ? "" : ` 區域 ${parsed.regionId}`;
  return `${name}${region} 現溫 ${formatTemp(parsed.currTemperature)}°C（閾值 ${formatTemp(parsed.ruleTemperature)}°C）`;
}

async function findActiveAlert(sourceId, dimensionKey) {
  const rows = await db.query(
    `
      SELECT id, status
      FROM alerts
      WHERE source = ?
        AND source_id = ?
        AND alert_type = ?
        AND dimension_key = ?
        AND status = 'active'::alert_status
      LIMIT 1
    `,
    [
      alertService.ALERT_SOURCES.FIRE,
      sourceId,
      alertService.ALERT_TYPES.THRESHOLD,
      dimensionKey,
    ],
  );
  return rows?.[0] || null;
}

function savePicture(buffer, { deviceKey, eventTime, recordId }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  return writeIsapiUploadPicture({
    subdir: "thermal-alarms",
    deviceKey,
    eventTime,
    recordId,
    pictureBuffer: buffer,
  });
}

async function persistThermalAlarm({ deviceId, parsed, images = [] }) {
  const numericDeviceId = Number(deviceId);
  if (!Number.isInteger(numericDeviceId) || numericDeviceId <= 0 || !parsed) {
    return { inserted: false };
  }

  // 事件列一律寫入；警報不重開靠下方 findActiveAlert／createAlert 去重
  const inactive = parsed.eventState === "inactive";
  const device = await loadDeviceRow(numericDeviceId);
  const deviceName = device?.name || `設備 ${numericDeviceId}`;
  const place = await loadFirePlace(numericDeviceId);
  const sourceId = place.systemId || numericDeviceId;
  const dimensionKey = dimensionKeyFor(numericDeviceId, parsed.regionId);
  const eventTime = eventTimeOrNow(parsed.dateTime);
  const displayName = String(deviceName || "").trim() || "火災檢測";
  const message = inactive
    ? `${displayName} 復歸`
    : buildMessage(deviceName, parsed);

  const inserted = await db.query(
    `
      INSERT INTO isapi_thermal_alarm_events (
        device_id, location_system_id, event_time, event_state,
        channel_id, channel_name, region_id,
        curr_temperature, rule_temperature, rule_type, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
      RETURNING id
    `,
    [
      numericDeviceId,
      place.systemId,
      eventTime,
      parsed.eventState,
      parsed.channelId,
      parsed.channelName || null,
      parsed.regionId,
      parsed.currTemperature,
      parsed.ruleTemperature,
      parsed.ruleType || null,
      JSON.stringify(parsed),
    ],
  );
  const eventId = inserted?.[0]?.id;
  if (eventId == null) return { inserted: false };

  const deviceKey = device?.host || String(numericDeviceId);
  // YS-2TD1217 multipart 順序：第 1 張可見光、第 2 張熱成像（非串流，為事件 JPEG）
  const visible = savePicture(images[0], {
    deviceKey,
    eventTime,
    recordId: `${eventId}-v`,
  });
  const thermal = savePicture(images[1], {
    deviceKey,
    eventTime,
    recordId: `${eventId}-t`,
  });
  const pictureThermalPath = thermal?.picturePath || null;
  const pictureVisiblePath = visible?.picturePath || null;
  if (pictureThermalPath || pictureVisiblePath) {
    await db.query(
      `
        UPDATE isapi_thermal_alarm_events
        SET picture_thermal_path = ?, picture_visible_path = ?
        WHERE id = ?
      `,
      [pictureThermalPath, pictureVisiblePath, eventId],
    );
  }

  let alertId = null;
  let openedAlert = false;
  let notifyLivePopup = false;
  if (inactive) {
    const active = await findActiveAlert(sourceId, dimensionKey);
    alertId = active?.id || null;
    try {
      // inactive 常缺 regionID → 清該設備所有 tma:{deviceId}:* active
      await resolveThermalAlertsForDevice(
        sourceId,
        numericDeviceId,
        "tma_inactive",
      );
    } catch (error) {
      logger.warn("[ISAPI Thermal] inactive 復歸失敗", {
        deviceId: numericDeviceId,
        error: error?.message || String(error),
      });
    }
  } else if (await isFireLicensed()) {
    // 同鍵已 active：走 createAlert → handleAlertUpdate，刷新現溫／閾值文案（不重打連動）
    const hadActive = Boolean(await findActiveAlert(sourceId, dimensionKey));
    try {
      const ruleId = await resolveFireRuleId(place);
      const alert = await alertService.createAlert({
        source: alertService.ALERT_SOURCES.FIRE,
        source_id: sourceId,
        alert_type: alertService.ALERT_TYPES.THRESHOLD,
        severity: alertService.SEVERITIES.ERROR,
        message,
        dimension_key: dimensionKey,
        rule_id: ruleId,
        origin: "thermal_tma",
      });
      alertId = alert?.id || null;
      openedAlert =
        !hadActive && alert?.status === alertService.ALERT_STATUS.ACTIVE;
      notifyLivePopup = alert?.status === alertService.ALERT_STATUS.ACTIVE;
    } catch (error) {
      logger.warn("[ISAPI Thermal] 建立／更新 fire 警報失敗", {
        deviceId: numericDeviceId,
        error: error?.message || String(error),
      });
    }
  }

  if (alertId != null) {
    await db.query(
      `UPDATE isapi_thermal_alarm_events SET alert_id = ? WHERE id = ?`,
      [alertId, eventId],
    );
  }

  if (notifyLivePopup) {
    websocketService.emitThermalTmaEvent({
      alertId,
      deviceId: numericDeviceId,
      deviceName,
      locationName: place.locationName,
      zoneName: place.zoneName,
      eventState: parsed.eventState,
      message,
    });
  }

  if (openedAlert || inactive) {
    void operationalEventService.recordEvent({
      source: "fire",
      event_kind: "state_change",
      created_at: eventTime,
      location_id: place.locationId,
      system_id: place.systemId,
      device_id: numericDeviceId,
      message,
      ref_table: "isapi_thermal_alarm_events",
      ref_id: eventId,
      payload: {
        eventState: parsed.eventState,
        currTemperature: parsed.currTemperature,
        ruleTemperature: parsed.ruleTemperature,
        regionId: parsed.regionId,
        pictureThermalPath,
        pictureVisiblePath,
      },
    });
  }

  return {
    inserted: true,
    id: eventId,
    alertId,
    openedAlert,
    pictureThermalPath,
    pictureVisiblePath,
  };
}

function mapThermalEventRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    deviceId: Number(row.device_id),
    deviceName: row.device_name || "",
    locationSystemId: row.location_system_id == null ? null : Number(row.location_system_id),
    alertId: row.alert_id == null ? null : Number(row.alert_id),
    eventTime: row.event_time,
    eventState: row.event_state,
    channelId: row.channel_id,
    channelName: row.channel_name || "",
    regionId: row.region_id,
    currTemperature: row.curr_temperature,
    ruleTemperature: row.rule_temperature,
    ruleType: row.rule_type || "",
    pictureThermalPath: row.picture_thermal_path || "",
    pictureVisiblePath: row.picture_visible_path || "",
  };
}

async function getThermalEventById(id) {
  const rows = await db.query(
    `
      SELECT e.*, d.name AS device_name
      FROM isapi_thermal_alarm_events e
      LEFT JOIN devices d ON d.id = e.device_id
      WHERE e.id = ?
      LIMIT 1
    `,
    [id],
  );
  return mapThermalEventRow(rows?.[0]);
}

async function getLatestThermalEvent({ alertId, deviceId, regionId }) {
  const params = [];
  const where = [];
  if (alertId != null) {
    params.push(alertId);
    where.push(`e.alert_id = ?`);
  }
  if (deviceId != null) {
    params.push(deviceId);
    where.push(`e.device_id = ?`);
  }
  if (regionId != null) {
    params.push(regionId);
    where.push(`e.region_id = ?`);
  }
  if (where.length === 0) return null;
  const rows = await db.query(
    `
      SELECT e.*, d.name AS device_name
      FROM isapi_thermal_alarm_events e
      LEFT JOIN devices d ON d.id = e.device_id
      WHERE ${where.join(" AND ")}
      ORDER BY e.event_time DESC, e.id DESC
      LIMIT 1
    `,
    params,
  );
  return mapThermalEventRow(rows?.[0]);
}

module.exports = {
  persistThermalAlarm,
  getThermalEventById,
  getLatestThermalEvent,
};
