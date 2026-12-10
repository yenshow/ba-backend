/**
 * 701 LOG_BYPASS 100-byte 事件解碼（對齊 Test-701BA-v3.ps1 Convert-EventRecord）
 */

const NORMAL_ACCESS_CODE = 0x0b;
const INVALID_CARD_CODE = 0x03;
function classifySoyalEvent(logCode) {
  if (logCode === NORMAL_ACCESS_CODE) return "success";
  if (logCode === INVALID_CARD_CODE) return "failed";
  return "unknown";
}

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
  const door = buf[19] || 1;
  const logCode = buf[1];
  // M03 的相同位置可含非零值，但 701 並未識別有效的使用者位址。
  const rawUserAddress = buf.readUInt16BE(11);
  const userAddress = logCode === INVALID_CARD_CODE ? 0 : rawUserAddress;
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
    rawUserAddress,
    tagUid,
    packetHex: buf.toString("hex").toUpperCase(),
  };
};

/**
 * TCP 封包無 REC_INDEX，以原始位元組建立去重鍵，相容已入庫紀錄。
 */
const buildSoyalDedupeKey = ({
  deviceId,
  area,
  node,
  door,
  eventTime,
  rawUserAddress,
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
    Number(rawUserAddress) || 0,
    String(tagUid || "").toLowerCase(),
    Number(logCode) || 0,
  ].join("|");
};

module.exports = {
  NORMAL_ACCESS_CODE,
  INVALID_CARD_CODE,
  decodeSoyalEventPacket,
  classifySoyalEvent,
  buildSoyalDedupeKey,
};
