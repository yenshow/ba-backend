/**
 * 701（data_source=soyal）人流 Provider：讀 soyal_access_events
 */

const db = require("../../../database/db");
const {
  NORMAL_ACCESS_CODE,
  classifySoyalEvent,
} = require("../../accessControl/soyal/soyalEventDecode");
const { resolveDoorEventDisplay } = require("../accessControlLogLabels");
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

function getSoyalEmployeeId(row, payloadEmployeeNo) {
  return normalizeEmployeeNo(row.employee_no) || normalizeEmployeeNo(payloadEmployeeNo) || null;
}

const transitionFields = {
  getKey: (event) => event.employeeId,
  getDirection: (event) => event.direction,
  getTime: (event) => event.timestamp,
};

function statsFromSoyalEvents(events) {
  return computeTransitionStats(events, transitionFields);
}

function resolvePhotoUrl(person) {
  const faceUrl = person.face_url != null ? String(person.face_url).trim() : "";
  if (faceUrl === "") return undefined;
  return faceUrl.startsWith("/") ? faceUrl : `/${faceUrl}`;
}

function mapSoyalRowToLog(row, idToDeviceName) {
  const payload = typeof row.payload === "object" && row.payload ? row.payload : {};
  const { eventType, eventLabel } = resolveDoorEventDisplay(
    classifySoyalEvent(row.log_code),
    row.direction,
  );

  const employeeId = getSoyalEmployeeId(row, payload.employeeNoString);
  const personName =
    (payload.personName != null && String(payload.personName).trim()) ||
    employeeId || "—";
  const deviceId =
    row.device_id != null && Number.isFinite(Number(row.device_id))
      ? Number(row.device_id)
      : null;

  return {
    id: `soyal-${row.id}`,
    personId: row.person_id != null ? Number(row.person_id) : null,
    personName,
    unitId: null,
    unitName: "",
    employeeId,
    eventType,
    eventLabel,
    verifyMethod: payload.verifyMethod || "卡片",
    mask: null,
    alcoholValue: null,
    alcoholUnit: null,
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
      `SELECT id, device_id, device_ip, direction, event_time,
              log_code, person_id, employee_no, payload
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
        .map((r) => normalizeEmployeeNo(r.employee_no))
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
      const no = normalizeEmployeeNo(r.employee_no);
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
      ? personByEmployeeNo.get(log.employeeId)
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

async function getTodayTransitions(locationId, statsResetAt) {
  if (!Number.isFinite(locationId) || locationId <= 0) return [];
  const { start, end } = resolvePeopleCountingStatsTimeRange({}, statsResetAt);
  const rows = await db.query(
    `SELECT direction, event_time, employee_no, payload->>'employeeNoString' AS payload_employee_no
     FROM soyal_access_events
     WHERE location_id = ? AND event_time >= ? AND event_time <= ?
       AND log_code = ? AND direction IN ('entry', 'exit')
     ORDER BY event_time DESC
     LIMIT ?`,
    [locationId, start.toISOString(), end.toISOString(), NORMAL_ACCESS_CODE, ENTRY_EXIT_MAX_RECORDS],
  );
  return rows.map((row) => ({
    employeeId: getSoyalEmployeeId(row, row.payload_employee_no),
    direction: row.direction,
    timestamp: row.event_time,
  }));
}

async function getSiteData(siteId, config) {
  const locationId = Number(siteId);
  const logs = await getTodayTransitions(locationId, config?.statsResetAt);
  const stats = statsFromSoyalEvents(logs);
  const persons =
    await personnelService.getPersonsWithAccessByLocationId(locationId);
  const grouped = groupPersonsByPersonGroup(persons || []);
  const logsByEmployee = groupEventsByKey(logs, (l) => l.employeeId);
  const units = grouped.map((group) => ({
    id: group.id,
    name: group.name,
    currentCount: statsFromSoyalEvents(
      collectUnitLogs(group, logsByEmployee),
    ).currentCount,
    totalCount: group.list.length,
  }));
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
  const group = groupPersonsByPersonGroup(persons).find(
    (entry) => entry.id === Number(unitId),
  );
  if (!group) return { personnel: [], entryCount: 0, exitCount: 0 };
  const logs = await getTodayTransitions(locationId, config?.statsResetAt);
  const logsByEmployee = groupEventsByKey(logs, (l) => l.employeeId);
  const personnel = group.list.map((p) => {
    const no = normalizeEmployeeNo(p.employee_no);
    const presence = resolvePersonPresenceFromEvents(
      logsByEmployee.get(no) || [],
      transitionFields,
    );
    return {
      id: p.id,
      unitId: group.id,
      employeeId: no,
      name: p.full_name || p.employee_no || "",
      photoUrl: resolvePhotoUrl(p),
      ...personnelPresenceFields(presence, ISO_PERSONNEL_TIME_FORMAT),
    };
  });
  const unitLogs = collectUnitLogs(group, logsByEmployee);
  const stats = statsFromSoyalEvents(unitLogs);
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
