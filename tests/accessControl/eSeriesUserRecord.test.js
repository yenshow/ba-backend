const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  encodeTagUid,
  decodeTagUid,
  encodeUserRecord,
  decodeUserRecord26,
  decodeUserEcho24,
  buildWriteUserHex,
  buildReadUserHex,
  buildEraseUserHex,
  isEmptyUserEcho,
  MODE_CARD_ONLY,
} = require("../../src/services/accessControl/soyal/protocol/eSeriesUserRecord");
const {
  parseProtocolHexResponse,
} = require("../../src/services/accessControl/soyal/tcpLinkClient");

describe("eSeriesUserRecord", () => {
  it("encodes site:code UID as FAQ DE39FC44", () => {
    const uid = encodeTagUid("56889:64580");
    assert.equal(uid.toString("hex").toUpperCase(), "00000000DE39FC44");
    assert.equal(decodeTagUid(uid), String(0xde39fc44));
  });

  it("builds write/read/erase hex bodies", () => {
    const record = encodeUserRecord({
      userAddress: 1,
      cardNo: "56889:64580",
      pin: "",
      mode: MODE_CARD_ONLY,
      group1: 0xff,
      group2: 0xff,
    });
    assert.equal(record.length, 26);
    assert.equal(record.readUInt16BE(0), 1);
    assert.equal(record.subarray(2, 10).toString("hex").toUpperCase(), "00000000DE39FC44");

    const writeHex = buildWriteUserHex(record, { withAntiPassback: true });
    assert.equal(writeHex.slice(0, 8), "83010001");
    assert.equal(buildWriteUserHex(record).slice(0, 8), "84010001");
    assert.equal(writeHex.length, (1 + 1 + 26) * 2);

    // FAQ: 87 00 01 01
    assert.equal(buildReadUserHex(1, 1).toLowerCase(), "87000101");
    // FAQ: 85 00 01 00 01
    assert.equal(buildEraseUserHex(1).toLowerCase(), "8500010001");
  });

  it("round-trips 26-byte record", () => {
    const record = encodeUserRecord({
      userAddress: 100,
      cardNo: "12345678",
      pin: "1212",
      doorBanks: ["Main", "WG"],
      expireYear: 27,
      expireMonth: 6,
      expireDay: 15,
    });
    const decoded = decodeUserRecord26(record);
    assert.equal(decoded.userAddress, 100);
    assert.equal(decoded.cardNo, "12345678");
    assert.equal(decoded.pin, "1212");
    assert.equal(decoded.group2 & 0x03, 0x03);
    assert.equal(decoded.expireYear, 27);
  });

  it("targets the same asymmetric address in write, read and erase commands", () => {
    const address = 10;
    const record = encodeUserRecord({ userAddress: address, cardNo: "5000000001" });
    assert.equal(buildWriteUserHex(record).slice(0, 8), "8401000a");
    assert.equal(buildReadUserHex(address, 1), "87000a01");
    assert.equal(buildEraseUserHex(address), "85000a000a");
    assert.equal(decodeUserRecord26(record).cardNo, "5000000001");
  });

  it("detects empty echo (all FF uid)", () => {
    const buf = Buffer.alloc(24, 0xff);
    const echo = decodeUserEcho24(buf);
    assert.equal(isEmptyUserEcho(echo), true);
  });

  it("does not allocate a slot with a PIN but no card UID", () => {
    const buf = Buffer.alloc(24);
    buf.writeUInt32BE(1234, 8);
    assert.equal(isEmptyUserEcho(decodeUserEcho24(buf)), false);
    assert.equal(isEmptyUserEcho(null), false);
  });
});

describe("parseProtocolHexResponse", () => {
  it("parses ACK frame", () => {
    // FAQ ACK: 7E 0D 00 04 …
    const ack = parseProtocolHexResponse("7E0D000401C2400F9110100000E6AD");
    assert.equal(ack.kind, "ack");
    assert.equal(ack.ok, true);
  });

  it("parses data frame with 24-byte user echo", () => {
    // 7E 1D 00 03 01 + 24 bytes + xor sum (dummy checksum)
    const data = Buffer.alloc(24, 0);
    data[4] = 0xde;
    data[5] = 0x39;
    data[6] = 0xfc;
    data[7] = 0x44;
    data[12] = MODE_CARD_ONLY;
    const frame = Buffer.concat([
      Buffer.from([0x7e, 0x1d, 0x00, 0x03, 0x01]),
      data,
      Buffer.from([0xfa, 0xab]),
    ]);
    const parsed = parseProtocolHexResponse(frame.toString("hex"));
    assert.equal(parsed.kind, "data");
    assert.equal(parsed.data.length, 24);
    const echo = decodeUserEcho24(parsed.data);
    assert.equal(echo.mode, MODE_CARD_ONLY);
  });
});
