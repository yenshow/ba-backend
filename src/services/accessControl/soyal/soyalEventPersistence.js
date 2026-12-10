/**
 * 701 事件入庫（去重 → ACK 前須提交成功）
 */

const db = require("../../../database/db");
const logger = require("../../../utils/logger").createLogger("soyalEventPersist");
const {
  decodeSoyalEventPacket,
  classifySoyalEvent,
  buildSoyalDedupeKey,
} = require("./soyalEventDecode");
const {
  resolveSoyalPlace,
  findSoyalDeviceByHost,
} = require("./soyalLocationResolver");
const websocketService = require("../../websocket/websocketService");
const operationalEventService = require("../../operationalEvents/operationalEventService");
const { resolveDoorEventDisplay } = require("../../peopleCounting/accessControlLogLabels");

const resolvePersonByUserAddress = async (query, deviceId, userAddress) => {
  const addr = Number(userAddress);
  if (!Number.isFinite(addr) || addr <= 0 || !deviceId) return null;
  const rows = await query(
    `SELECT m.person_id, p.employee_no, p.full_name
     FROM soyal_person_mappings m
     JOIN persons p ON p.id = m.person_id
     WHERE m.device_id = ? AND m.user_address = ?
     LIMIT 1`,
    [deviceId, addr],
  );
  const row = rows?.[0];
  if (!row) return null;
  return {
    personId: Number(row.person_id),
    employeeNo: row.employee_no != null ? String(row.employee_no).trim() : "",
    personName: row.full_name != null ? String(row.full_name).trim() : "",
  };
};

/**
 * @param {{ packet: Buffer, remoteIp: string, deviceId?: number|null }} input
 * @returns {Promise<void>}
 */
const persistSoyalEventPacket = async ({ packet, remoteIp, deviceId }) => {
  const decoded = decodeSoyalEventPacket(packet);
  if (!decoded) {
    throw new Error("701 事件封包長度不足或無效");
  }

  let device = null;
  if (deviceId != null && Number(deviceId) > 0) {
    device = { deviceId: Number(deviceId), host: String(remoteIp || "").trim() };
  } else {
    device = await findSoyalDeviceByHost(remoteIp);
  }
  const resolvedDeviceId = device?.deviceId ?? null;
  const deviceIp = String(device?.host || remoteIp || "0.0.0.0")
    .replace(/^::ffff:/i, "")
    .trim();

  const place = resolvedDeviceId
    ? await resolveSoyalPlace({
        deviceId: resolvedDeviceId,
        area: decoded.area,
        node: decoded.node,
        door: decoded.door,
      })
    : null;

  const result = classifySoyalEvent(decoded.logCode);
  const direction = result === "success" ? place?.deviceRole ?? null : null;
  const { eventLabel } = resolveDoorEventDisplay(result, direction);
  const dedupeKey = buildSoyalDedupeKey({
    ...decoded,
    deviceId: resolvedDeviceId,
  });

  const payload = {
    source: "soyal",
    area: decoded.area,
    node: decoded.node,
    door: decoded.door,
    logCode: decoded.logCode,
    logSubcode: decoded.logSubcode,
    logSubfunction: decoded.logSubfunction,
    userAddress: decoded.userAddress,
    tagUid: decoded.tagUid,
    packetHex: decoded.packetHex,
    employeeNoString: null,
    personName: null,
    cardNo: decoded.tagUid,
    verifyMethod: "卡片",
  };

  const event = await db.transaction(async (query) => {
    const person = await resolvePersonByUserAddress(
      query,
      resolvedDeviceId,
      decoded.userAddress,
    );
    if (person?.employeeNo) payload.employeeNoString = person.employeeNo;
    if (person?.personName) payload.personName = person.personName;

    const inserted = await query(
      `INSERT INTO soyal_access_events (
         device_id, device_ip, location_id, direction, event_time,
         area, node, door, log_code, user_address, tag_uid,
         person_id, employee_no, result, dedupe_key, payload
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id`,
      [
        resolvedDeviceId,
        deviceIp || "0.0.0.0",
        place?.locationId ?? null,
        direction,
        decoded.eventTime.toISOString(),
        decoded.area,
        decoded.node,
        decoded.door,
        decoded.logCode,
        decoded.userAddress,
        decoded.tagUid || null,
        person?.personId ?? null,
        person?.employeeNo || null,
        result,
        dedupeKey,
        JSON.stringify(payload),
      ],
    );
    return inserted.length === 0 ? null : { id: Number(inserted[0].id), person };
  });
  if (!event) return;

  const locationId = place?.locationId ?? null;
  try {
    if (locationId != null) {
      websocketService.emitIsapiAccessEvent({
        source: "soyal",
        locationId,
        deviceId: resolvedDeviceId,
        deviceRole: direction,
        zoneName: place.zoneName,
        locationName: place.locationName,
        eventLabel,
      });
    }
    await operationalEventService.recordEvent({
      source: "people_counting",
      event_kind: "access",
      ref_table: "soyal_access_events",
      ref_id: event.id,
      device_id: resolvedDeviceId,
      message: `701 ${eventLabel}`,
      payload: {
        accessKind: "door",
        source: "soyal",
        deviceId: resolvedDeviceId,
        locationId,
        direction,
        result,
        userAddress: decoded.userAddress,
        tagUid: decoded.tagUid,
        employeeNo: event.person?.employeeNo || null,
        personName: event.person?.personName || null,
      },
    });
  } catch (error) {
    logger.warn("701 事件入庫後通知失敗", {
      id: event.id,
      error: error?.message || String(error),
    });
  }
};

module.exports = {
  persistSoyalEventPacket,
};
