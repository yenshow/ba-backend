/**
 * 701 事件入庫（去重 → ACK 前須提交成功）
 */

const db = require("../../../database/db");
const logger = require("../../../utils/logger").createLogger("soyalEventPersist");
const {
  decodeSoyalEventPacket,
  classifySoyalResult,
  buildSoyalDedupeKey,
} = require("./soyalEventDecode");
const {
  resolveSoyalPlace,
  findSoyalDeviceByHost,
} = require("./soyalLocationResolver");
const websocketService = require("../../websocket/websocketService");
const operationalEventService = require("../../operationalEvents/operationalEventService");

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
 * @returns {Promise<{ inserted: boolean, id?: number, locationId?: number|null }>}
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

  const result = classifySoyalResult(decoded);
  const direction =
    result === "success" && place?.deviceRole ? place.deviceRole : null;

  const dedupeKey = buildSoyalDedupeKey({
    deviceId: resolvedDeviceId,
    area: decoded.area,
    node: decoded.node,
    door: decoded.door,
    eventTime: decoded.eventTime,
    userAddress: decoded.userAddress,
    tagUid: decoded.tagUid,
    logCode: decoded.logCode,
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

  return db.transaction(async (query) => {
    await query("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [
      `soyal-access:${dedupeKey}`,
    ]);
    const existing = await query(
      `SELECT id FROM soyal_access_events WHERE dedupe_key = ? LIMIT 1`,
      [dedupeKey],
    );
    if (existing?.[0]?.id != null) {
      return {
        inserted: false,
        id: Number(existing[0].id),
        locationId: place?.locationId ?? null,
      };
    }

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
        decoded.userAddress || null,
        decoded.tagUid || null,
        person?.personId ?? null,
        person?.employeeNo || null,
        result,
        dedupeKey,
        JSON.stringify(payload),
      ],
    );
    const id = Number(inserted?.[0]?.id);
    return {
      inserted: true,
      id,
      locationId: place?.locationId ?? null,
      place,
      result,
      direction,
      deviceId: resolvedDeviceId,
      payload,
      person,
      eventTime: decoded.eventTime,
    };
  }).then(async (out) => {
    if (!out.inserted) return out;
    try {
      if (out.locationId != null) {
        websocketService.emitIsapiAccessEvent({
          source: "soyal",
          locationId: out.locationId,
          deviceId: out.deviceId,
          deviceRole: out.direction === "entry" || out.direction === "exit"
            ? out.direction
            : undefined,
          zoneName: out.place?.zoneName,
          locationName: out.place?.locationName,
          eventLabel:
            out.result === "failed"
              ? "失敗"
              : out.direction === "exit"
                ? "離開"
                : out.direction === "entry"
                  ? "進入"
                  : "刷卡",
        });
      }
      await operationalEventService.recordEvent({
        source: "people_counting",
        event_kind: "access",
        ref_table: "soyal_access_events",
        ref_id: out.id,
        device_id: out.deviceId,
        message:
          out.result === "success"
            ? `701 刷卡（${out.direction || "未對應方向"}）`
            : "701 刷卡事件",
        payload: {
          accessKind: "door",
          source: "soyal",
          deviceId: out.deviceId,
          locationId: out.locationId,
          direction: out.direction,
          result: out.result,
          userAddress: out.payload?.userAddress,
          tagUid: out.payload?.tagUid,
          employeeNo: out.person?.employeeNo || null,
          personName: out.person?.personName || null,
        },
      });
    } catch (error) {
      logger.warn("701 事件入庫後副作用失敗", {
        id: out.id,
        error: error?.message || String(error),
      });
    }
    return out;
  });
};

module.exports = {
  persistSoyalEventPacket,
};
