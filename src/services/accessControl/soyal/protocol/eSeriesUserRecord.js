/**
 * SOYAL E／V5 系列一般卡 User Record（83H／84H／85H／87H）
 * 對齊 Protocol 4V04 §2.19–2.22；2000 Hex 從功能碼起（不含 7E／Len／DID／XOR／SUM）
 *
 * 定版樣本（FAQ 寫→讀→刪→讀，UserAddress=1，UID=DE39FC44）：
 *   Write 83H body: 8301000100000000DE39FC44000000005800FFFF0000000000000000
 *   Read  87H body: 87000101
 *   Erase 85H body: 8500010001
 */

const RECORD_BYTES = 26;
const ECHO_DATA_BYTES = 24;

/** Mode：Card-only 風格（FAQ 實測 0x58；bit4+bit3＝略過人臉相關） */
const MODE_CARD_ONLY = 0x58;
/** Mode：Card or PIN（bit7/6 = 10） */
const MODE_CARD_OR_PIN = 0x80;
/** Mode bit2：啟用效期檢查 */
const MODE_EXPIRE_BIT = 0x04;

const toUInt16 = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0 || v > 0xffff) {
    throw new Error(`UserAddress 超出範圍: ${n}`);
  }
  return Math.trunc(v);
};

/**
 * 卡號 → 8-byte Tag UID（右對齊 big-endian；支援 site:code）
 * 56889:64580 → 00 00 00 00 DE 39 FC 44
 */
const encodeTagUid = (cardNo) => {
  const raw = String(cardNo ?? "").trim();
  let value = 0n;
  if (raw.includes(":")) {
    const [hi, lo] = raw.split(":");
    const a = BigInt(String(hi).replace(/\D/g, "") || "0");
    const b = BigInt(String(lo).replace(/\D/g, "") || "0");
    value = ((a & 0xffffn) << 16n) | (b & 0xffffn);
  } else {
    const digits = raw.replace(/\D/g, "") || "0";
    value = BigInt(digits);
  }
  if (value > 0xffffffffffffffffn) {
    throw new Error("卡號超過 8 bytes");
  }
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(value);
  return buf;
};

const decodeTagUid = (buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return "";
  const value = buf.readBigUInt64BE(0);
  return value.toString(10);
};

const encodePin = (pin) => {
  const buf = Buffer.alloc(4);
  const s = pin != null ? String(pin).trim() : "";
  if (!s) return buf;
  const digits = s.replace(/\D/g, "");
  if (!digits) return buf;
  const n = Number(digits);
  if (!Number.isFinite(n) || n < 0 || n > 0xffffffff) {
    throw new Error("PIN 超出 32-bit");
  }
  buf.writeUInt32BE(Math.trunc(n), 0);
  return buf;
};

const decodePin = (buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return "";
  const n = buf.readUInt32BE(0);
  return n === 0 ? "" : String(n);
};

/**
 * Door group bits（Group2 bit0=Door1=Main，bit1=Door2=WG；見協定 ※1／85H 註）
 * @param {Array<'Main'|'WG'|string>} banks
 */
const encodeDoorGroups = (banks = []) => {
  let group1 = 0;
  let group2 = 0;
  for (const b of banks) {
    const s = String(b || "").trim().toUpperCase();
    if (s === "MAIN") group2 |= 0x01;
    else if (s === "WG") group2 |= 0x02;
  }
  if (group1 === 0 && group2 === 0) {
    group2 = 0xff;
    group1 = 0xff;
  }
  return { group1, group2 };
};

const buildMode = ({ hasPin = false, enableExpire = false } = {}) => {
  let mode = hasPin ? MODE_CARD_OR_PIN : MODE_CARD_ONLY;
  if (enableExpire) mode |= MODE_EXPIRE_BIT;
  return mode & 0xff;
};

/**
 * @returns {Buffer} 26-byte record
 */
const encodeUserRecord = ({
  userAddress,
  cardNo,
  pin = "",
  mode,
  zone = 0,
  group1,
  group2,
  expireYear = 0,
  expireMonth = 0,
  expireDay = 0,
  level = 0,
  option = 0,
  doorBanks,
} = {}) => {
  const addr = toUInt16(userAddress);
  const uid = encodeTagUid(cardNo);
  const pinBuf = encodePin(pin);
  const doors =
    group1 != null && group2 != null
      ? { group1: group1 & 0xff, group2: group2 & 0xff }
      : encodeDoorGroups(doorBanks);
  const modeByte =
    mode != null
      ? mode & 0xff
      : buildMode({ hasPin: Boolean(String(pin || "").trim()), enableExpire: expireYear > 0 });

  const buf = Buffer.alloc(RECORD_BYTES);
  buf.writeUInt16BE(addr, 0);
  uid.copy(buf, 2);
  pinBuf.copy(buf, 10);
  buf[14] = modeByte;
  buf[15] = zone & 0xff;
  buf[16] = doors.group1;
  buf[17] = doors.group2;
  buf[18] = expireYear & 0xff;
  buf[19] = expireMonth & 0xff;
  buf[20] = expireDay & 0xff;
  buf[21] = level & 0xff;
  buf[22] = option & 0xff;
  // 23..25 reserved 0
  return buf;
};

/** 24-byte echo（無 UserAddress）→ 欄位 */
const decodeUserEcho24 = (data) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < ECHO_DATA_BYTES) {
    throw new Error(`87H 回傳資料長度不足（${buf.length}）`);
  }
  return {
    cardNo: decodeTagUid(buf.subarray(0, 8)),
    pin: decodePin(buf.subarray(8, 12)),
    mode: buf[12],
    zone: buf[13],
    group1: buf[14],
    group2: buf[15],
    expireYear: buf[16],
    expireMonth: buf[17],
    expireDay: buf[18],
    level: buf[19],
    option: buf[20],
    rawHex: buf.subarray(0, ECHO_DATA_BYTES).toString("hex"),
  };
};

/** 26-byte record decode */
const decodeUserRecord26 = (data) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < RECORD_BYTES) {
    throw new Error(`User record 長度不足（${buf.length}）`);
  }
  const echo = decodeUserEcho24(buf.subarray(2, 2 + ECHO_DATA_BYTES));
  return {
    userAddress: buf.readUInt16BE(0),
    ...echo,
  };
};

/** 空槽／已清除：UID 與 PIN 欄位皆未設定。 */
const isEmptyUserEcho = (echo) => {
  if (!echo?.rawHex) return false;
  const raw = echo.rawHex.toLowerCase();
  const uid = raw.slice(0, 16);
  const pin = raw.slice(16, 24);
  return (uid === "ffffffffffffffff" || uid === "0000000000000000")
    && (pin === "ffffffff" || pin === "00000000");
};

/**
 * 2000 Hex bodies（0x 前綴可選）
 * 預設寫入用 84H（不帶 APB option 語意）
 */
const buildWriteUserHex = (record, { withAntiPassback = false } = {}) => {
  const rec = Buffer.isBuffer(record) ? record : encodeUserRecord(record);
  if (rec.length !== RECORD_BYTES) {
    throw new Error("User record 須為 26 bytes");
  }
  const cmd = withAntiPassback ? 0x83 : 0x84;
  return Buffer.concat([Buffer.from([cmd, 0x01]), rec]).toString("hex");
};

const buildReadUserHex = (userAddress, nums = 1) => {
  const addr = toUInt16(userAddress);
  const n = Math.min(255, Math.max(1, Number(nums) || 1));
  const buf = Buffer.alloc(4);
  buf[0] = 0x87;
  buf.writeUInt16BE(addr, 1);
  buf[3] = n;
  return buf.toString("hex");
};

const buildEraseUserHex = (userAddress, endAddress = userAddress) => {
  const start = toUInt16(userAddress);
  const end = toUInt16(endAddress);
  const buf = Buffer.alloc(5);
  buf[0] = 0x85;
  buf.writeUInt16BE(start, 1);
  buf.writeUInt16BE(end, 3);
  return buf.toString("hex");
};

/** 效期 Date → YY/MM/DD（兩位年） */
const expirePartsFromDate = (dateLike) => {
  if (!dateLike) return { expireYear: 0, expireMonth: 0, expireDay: 0 };
  const d = dateLike instanceof Date ? dateLike : new Date(dateLike);
  if (Number.isNaN(d.getTime())) return { expireYear: 0, expireMonth: 0, expireDay: 0 };
  return {
    expireYear: d.getFullYear() % 100,
    expireMonth: d.getMonth() + 1,
    expireDay: d.getDate(),
  };
};

module.exports = {
  RECORD_BYTES,
  ECHO_DATA_BYTES,
  MODE_CARD_ONLY,
  MODE_CARD_OR_PIN,
  encodeTagUid,
  decodeTagUid,
  encodePin,
  encodeDoorGroups,
  buildMode,
  encodeUserRecord,
  decodeUserEcho24,
  decodeUserRecord26,
  isEmptyUserEcho,
  buildWriteUserHex,
  buildReadUserHex,
  buildEraseUserHex,
  expirePartsFromDate,
};
