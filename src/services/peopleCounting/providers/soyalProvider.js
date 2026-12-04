/**
 * 701（data_source=soyal）人流 Provider：讀 soyal_access_events
 */

const db = require("../../../database/db");
const personnelService = require("../../personnel/personnelService");
const { getDeviceNameByIds } = require("../../../utils/deviceHelpers");
const {
  computeTransitionStats,
  resolvePersonPresenceFromEvents,
} = require("../../entryExit/stats");
const {
  groupEventsByKey,
  personnelPresenceFields,
  ISO_PERSONNEL_TIME_FORMAT,
  collectUnitLogs,
  normalizeEmployeeNo,
} = require("../helpers/entryExitStats");
const {
  ENTRY_EXIT_MAX_RECORDS,
  resolveStatsTimeRange,
} = require("../../entryExit/resolveTimeOptions");
const {
  resolvePeopleCountingStatsTimeRange,
} = require("../peopleCountingConfig");
const { groupPersonsByPersonGroup } = require("../../../utils/personGroupUtils");

function soyalLogDirection(log) {
  return log.eventType === "entry" || log.eventType === "exit"
    ? log.eventType
    : null;
}

function statsFromSoyalLogs(logs) {
  return computeTransitionStats(logs || [], {
    getKey: (log) => log.employeeId,
    getDirection: soyalLogDirection,
    getTime: (log) => log.timestamp,
  });
}

function resolvePhotoUrl(person) {
  const faceUrl = person.face_url != null ? String(person.face_url).trim() : "";
  if (faceUrl === "") return undefined;
  return faceUrl.startsWith("/") ? faceUrl : `/${faceUrl}`;
}

function mapSoyalRowToLog(row, idToDeviceName) {
  const payload = typeof row.payload === "object" && row.payload ? row.payload : {};
  const result = String(row.result || "").trim();
  let eventType = "failed";
  let eventLabel = "失敗";
  if (result === "success") {
    if (row.direction === "exit" || row.direction === "entry") {
      eventType = row.direction;
      eventLabel = eventType === "exit" ? "離開" : "進入";
    } else {
      // 成功刷卡但未對到地點門點：入 logs，不灌進／出場統計
      eventType = "failed";
      eventLabel = "通過（未對應門點）";
    }
  } else if (result === "unknown") {
    eventType = "failed";
    eventLabel = "未知";
  }

  const employeeId =
    (row.employee_no != null && String(row.employee_no).trim()) ||
    (payload.employeeNoString != null && String(payload.employeeNoString).trim()) ||
    null;
  const personName =
    (payload.personName != null && String(payload.personName).trim()) ||
    (employeeId ? "" : "—");
  const deviceId =
    row.device_id != null && Number.isFinite(Number(row.device_id))
      ? Number(row.device_id)
      : null;

  return {
    id: `soyal-${row.id}`,
    personId: row.person_id != null ? Number(row.person_id) : null,
    personName: personName || (employeeId ? employeeId : "—"),
    unitId: null,
    unitName: "",
    employeeId,
    eventType,
    eventLabel,
    verifyMethod: payload.verifyMethod || "卡片",
    mask: null,
    timestamp: row.event_time,
    deviceScreenshotUrl: "",
    deviceName:
      (deviceId != null ? idToDeviceName.get(deviceId) : null) ||
      row.device_ip ||
      "",
    source: "soyal",
  };
}

async function getSoyalSiteLogs(options = {}) {
  const locationId = Number(options.locationId);
  if (!Number.isFinite(locationId) || locationId <= 0) {
    return { logs: [], total: 0 };
  }
  const { start, end } = resolveStatsTimeRange({
    startTime: options.startTime,
    endTime: options.endTime,
  });
  const limitNum = Math.min(
    Math.max(Number(options.limit) || 50, 1),
    ENTRY_EXIT_MAX_RECORDS,
  );
  const offsetNum = Math.max(Number(options.offset) || 0, 0);
  const rangeParams = [locationId, start.toISOString(), end.toISOString()];

  const [countRows, rows] = await Promise.all([
    db.query(
      `SELECT COUNT(*)::int AS cnt
       FROM soyal_access_events
       WHERE location_id = ?
         AND event_time >= ? AND event_time <= ?`,
      rangeParams,
    ),
    db.query(
      `SELECT id, device_id, device_ip, location_id, direction, event_time,
              result, person_id, employee_no, payload
       FROM soyal_access_events
       WHERE location_id = ?
         AND event_time >= ? AND event_time <= ?
       ORDER BY event_time DESC
       LIMIT ? OFFSET ?`,
      [...rangeParams, limitNum, offsetNum],
    ),
  ]);

  const deviceIds = [
    ...new Set(
      (rows || [])
        .map((r) => Number(r.device_id))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  ];
  const idToDeviceName = await getDeviceNameByIds(deviceIds);

  const employeeNos = [
    ...new Set(
      (rows || [])
        .map((r) => (r.employee_no != null ? String(r.employee_no).trim() : ""))
        .filter(Boolean),
    ),
  ];
  const personByEmployeeNo = new Map();
  if (employeeNos.length > 0) {
    const placeholders = employeeNos.map(() => "?").join(",");
    const personRows = await db.query(
      `SELECT p.id, p.employee_no, p.full_name, p.person_group_id, pg.name AS unit_name
       FROM persons p
       LEFT JOIN person_groups pg ON p.person_group_id = pg.id
       WHERE p.employee_no IN (${placeholders})`,
      employeeNos,
    );
    for (const r of personRows || []) {
      const no = r.employee_no != null ? String(r.employee_no).trim() : "";
      if (!no) continue;
      personByEmployeeNo.set(no, {
        personId: r.id,
        personName: r.full_name != null ? String(r.full_name).trim() : "",
        unitId: r.person_group_id != null ? Number(r.person_group_id) : null,
        unitName: r.unit_name != null ? String(r.unit_name).trim() : "",
      });
    }
  }

  const logs = (rows || []).map((row) => {
    const log = mapSoyalRowToLog(row, idToDeviceName);
    const info = log.employeeId
      ? personByEmployeeNo.get(String(log.employeeId).trim())
      : null;
    if (info) {
      log.personId = info.personId;
      log.personName = info.personName || log.personName;
      log.unitId = info.unitId;
      log.unitName = info.unitName;
    }
    return log;
  });

  return { logs, total: Number(countRows?.[0]?.cnt) || 0 };
}

async function getTodaySiteLogs(config, options = {}) {
  const locationId = Number(config.locationId);
  if (!Number.isFinite(locationId) || locationId <= 0) return [];
  const { start, end } = resolvePeopleCountingStatsTimeRange(
    { startTime: options.startTime, endTime: options.endTime },
    config.statsResetAt,
  );
  const { logs } = await getSoyalSiteLogs({
    locationId,
    startTime: start.toISOString(),
    endTime: end.toISOString(),
    limit: options.limit ?? ENTRY_EXIT_MAX_RECORDS,
    offset: options.offset ?? 0,
  });
  return logs;
}

async function getSiteData(siteId, config) {
  const locationId = Number(siteId);
  const logs = await getTodaySiteLogs({ ...config, locationId }, {});
  const stats = statsFromSoyalLogs(logs);
  const persons =
    await personnelService.getPersonsWithAccessByLocationId(locationId);
  const grouped = groupPersonsByPersonGroup(persons || []);
  const logsByEmployee = groupEventsByKey(logs, (l) => l.employeeId);
  const units = grouped.map((g) => {
    const unitLogs = collectUnitLogs(
      g.persons,
      logsByEmployee,
      normalizeEmployeeNo,
    );
    const unitStats = statsFromSoyalLogs(unitLogs);
    return {
      id: g.groupId,
      name: g.groupName,
      currentCount: unitStats.currentCount,
      totalCount: (g.persons || []).length,
    };
  });
  return {
    entryCount: stats.entryCount,
    exitCount: stats.exitCount,
    currentCount: stats.currentCount,
    units,
  };
}

async function getSiteLogs(siteId, config, options = {}) {
  return getSoyalSiteLogs({
    locationId: Number(siteId),
    startTime: options.startTime,
    endTime: options.endTime,
    limit: options.limit,
    offset: options.offset,
  });
}

async function getUnitPersonnel(unitId, siteId, config) {
  const locationId = Number(siteId);
  const persons =
    await personnelService.getPersonsWithAccessByLocationId(locationId);
  const inUnit = (persons || []).filter(
    (p) => Number(p.person_group_id) === Number(unitId),
  );
  const logs = await getTodaySiteLogs({ ...config, locationId }, {});
  const logsByEmployee = groupEventsByKey(logs, (l) => l.employeeId);
  const personnel = inUnit.map((p) => {
    const no = normalizeEmployeeNo(p.employee_no);
    const presence = resolvePersonPresenceFromEvents(
      logsByEmployee.get(no) || [],
      {
        getDirection: soyalLogDirection,
        getTime: (log) => log.timestamp,
      },
    );
    return {
      id: p.id,
      unitId: p.person_group_id || 0,
      employeeId: no,
      name: p.full_name || p.employee_no || "",
      photoUrl: resolvePhotoUrl(p),
      ...personnelPresenceFields(presence, ISO_PERSONNEL_TIME_FORMAT),
    };
  });
  const unitLogs = collectUnitLogs(inUnit, logsByEmployee, normalizeEmployeeNo);
  const stats = statsFromSoyalLogs(unitLogs);
  return {
    personnel,
    entryCount: stats.entryCount,
    exitCount: stats.exitCount,
  };
}

module.exports = {
  getSiteData,
  getSiteLogs,
  getUnitPersonnel,
};
