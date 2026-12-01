/**
 * 能源儀表板告警通知（incident + insight 合併）
 */
const db = require("../../database/db");
const alertService = require("../alerts/alertService");
const energySettingsService = require("./energySettingsService");
const energyInsightEvaluator = require("./energyInsightEvaluator");
const energyAlertEvaluator = require("./energyAlertEvaluator");

function mapIncident(alert) {
  return {
    id: alert.id,
    kind: "incident",
    message: alert.message,
    severity: alert.severity,
    created_at: alert.created_at,
    updated_at: alert.updated_at,
    source: alert.source,
    source_id: alert.source_id,
    dimension_key: alert.dimension_key,
    alert_type: alert.alert_type,
    source_name: alert.source_name || alert.device_name || null,
  };
}

function sortByTimeDesc(a, b) {
  return (
    new Date(b.updated_at || b.created_at).getTime() -
    new Date(a.updated_at || a.created_at).getTime()
  );
}

async function getDeviceOfflineIncidents(deviceIds) {
  const ids = (deviceIds || [])
    .map((id) => parseInt(id, 10))
    .filter((n) => Number.isFinite(n));
  if (ids.length === 0) return [];

  const rows = await db.query(
    `
    SELECT a.id, a.source, a.source_id, a.alert_type, a.dimension_key,
           a.severity, a.message, a.status, a.created_at, a.updated_at,
           d.name AS device_name
    FROM alerts a
    INNER JOIN active_devices d ON d.id = a.source_id
    WHERE a.status = 'active'
      AND a.source = 'device'
      AND a.alert_type = 'offline'
      AND a.source_id = ANY($1::int[])
    ORDER BY a.updated_at DESC
    LIMIT 20
    `,
    [ids],
  );

  return (rows || []).map((row) =>
    mapIncident({
      ...row,
      source_name: row.device_name,
    }),
  );
}

/**
 * @param {{ limit?: number }} opts
 */
async function getDashboardNotifications(opts = {}) {
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 8, 1), 50);
  const { config } = await energySettingsService.getSettings();
  const includeIds = config.include_device_ids || [];

  const [energyResult, deviceOffline, insights] = await Promise.all([
    alertService.getAlerts({
      source: alertService.ALERT_SOURCES.ENERGY,
      status: "active",
      limit: 30,
      orderBy: "updated_at",
      order: "desc",
    }),
    getDeviceOfflineIncidents(includeIds),
    energyInsightEvaluator.evaluateEnergyInsights(),
  ]);

  const energyIncidents = (energyResult?.alerts || []).map(mapIncident);

  const seenDeviceOffline = new Set();
  const mergedDeviceOffline = deviceOffline.filter((a) => {
    if (seenDeviceOffline.has(a.source_id)) return false;
    seenDeviceOffline.add(a.source_id);
    return !energyIncidents.some(
      (e) =>
        e.source_id === a.source_id &&
        e.dimension_key === energyAlertEvaluator.DIM_METER_STALE,
    );
  });

  const incidents = [...energyIncidents, ...mergedDeviceOffline].sort(
    sortByTimeDesc,
  );
  const insightItems = insights.map((i) => ({ ...i, severity: "insight" }));
  const combined = [...incidents, ...insightItems].sort(sortByTimeDesc);

  return {
    incidents,
    insights: insightItems,
    items: combined.slice(0, limit),
    totalIncidents: incidents.length,
    totalInsights: insightItems.length,
  };
}

module.exports = { getDashboardNotifications };
