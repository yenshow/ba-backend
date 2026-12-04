/**
 * 701 LOG_BYPASS 100-byte 事件解碼（對齊 Test-701BA-v3.ps1 Convert-EventRecord）
 */

const readUInt16Be = (buf, offset) =>
  (buf[offset] << 8) | buf[offset + 1];

/**
 * @param {Buffer|Uint8Array} packet
 * @returns {object|null}
 */
const decodeSoyalEventPacket = (packet) => {
  if (!packet || packet.length < 100) return null;
  const buf = Buffer.isBuffer(packet) ? packet : Buffer.from(packet);

  let eventTime = null;
  const yearTail = buf[9];
  if (yearTail <= 99) {
    try {
      const year = 2000 + yearTail;
      const month = buf[8];
      const day = buf[7];
      const hour = buf[5];
      const minute = buf[4];
      const second = buf[3];
      eventTime = new Date(year, month - 1, day, hour, minute, second);
      if (Number.isNaN(eventTime.getTime())) eventTime = null;
    } catch {
      eventTime = null;
    }
  }

  const tagUid =
    "0x" +
    [21, 22, 17, 18]
      .map((i) => buf[i].toString(16).padStart(2, "0").toUpperCase())
      .join("");

  const area = buf[92];
  const sourceNode = buf[2];
  const readerNode = buf[10];
  const controllerNodeTail = buf[96];
  const node =
    sourceNode >= 1 && sourceNode <= 254
      ? sourceNode
      : controllerNodeTail >= 1 && controllerNodeTail <= 254
        ? controllerNodeTail
        : readerNode;
  const door = Math.max(1, buf[19] || 1);
  const logCode = buf[1];
  const userAddress = readUInt16Be(buf, 11);
  const logSubcode = buf[13];
  const logSubfunction = buf[14];

  return {
    eventTime: eventTime || new Date(),
    area,
    node,
    door,
    logCode,
    logSubcode,
    logSubfunction,
    userAddress,
    tagUid,
    sourceNode,
    readerNode,
    controllerNodeTail,
    packetHex: buf.toString("hex").toUpperCase(),
  };
};

/** 簡易結果分類：有使用者位址視為成功刷卡；其餘 unknown／依 subcode 標失敗可後補 */
const classifySoyalResult = (decoded) => {
  if (!decoded) return "unknown";
  const addr = Number(decoded.userAddress);
  if (Number.isFinite(addr) && addr > 0) return "success";
  return "unknown";
};

/**
 * 去重鍵：同設備＋Area／站／門＋事件秒＋使用者／卡／log（TCP 封包無 REC_INDEX）
 */
const buildSoyalDedupeKey = ({
  deviceId,
  area,
  node,
  door,
  eventTime,
  userAddress,
  tagUid,
  logCode,
}) => {
  const t =
    eventTime instanceof Date && !Number.isNaN(eventTime.getTime())
      ? eventTime.toISOString().replace(/\.\d{3}Z$/, "Z")
      : "notime";
  return [
    Number(deviceId) || 0,
    Number(area) || 0,
    Number(node) || 0,
    Number(door) || 1,
    t,
    Number(userAddress) || 0,
    String(tagUid || "").toLowerCase(),
    Number(logCode) || 0,
  ].join("|");
};

module.exports = {
  decodeSoyalEventPacket,
  classifySoyalResult,
  buildSoyalDedupeKey,
};
