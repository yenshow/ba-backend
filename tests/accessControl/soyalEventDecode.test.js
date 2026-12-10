const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  decodeSoyalEventPacket,
  classifySoyalEvent,
  buildSoyalDedupeKey,
} = require("../../src/services/accessControl/soyal/soyalEventDecode");

describe("soyalEventDecode", () => {
  it("decodes 100-byte sample like Test-701BA ReplayEvent", () => {
    const packet = Buffer.alloc(100, 0);
    const time = new Date(2026, 11, 3, 14, 30, 15);
    packet[0] = 0x21;
    packet[1] = 11;
    packet[2] = 1;
    packet[3] = time.getSeconds();
    packet[4] = time.getMinutes();
    packet[5] = time.getHours();
    packet[7] = time.getDate();
    packet[8] = time.getMonth() + 1;
    packet[9] = time.getFullYear() - 2000;
    packet[11] = 0x23;
    packet[12] = 0x29; // user 9001
    packet[19] = 1;
    packet[92] = 0;
    packet[96] = 1;
    packet[21] = 0x00;
    packet[22] = 0x00;
    packet[17] = 0x90;
    packet[18] = 0x01;

    const decoded = decodeSoyalEventPacket(packet);
    assert.ok(decoded);
    assert.equal(decoded.node, 1);
    assert.equal(decoded.door, 1);
    assert.equal(decoded.area, 0);
    assert.equal(decoded.logCode, 11);
    assert.equal(decoded.userAddress, 0x2329);
    assert.equal(classifySoyalEvent(decoded.logCode), "success");
    const key = buildSoyalDedupeKey({
      deviceId: 86,
      ...decoded,
    });
    assert.match(key, /^86\|0\|1\|1\|/);
  });

  it("uses the wire event code even when the identity bytes are nonzero", () => {
    const packet = Buffer.alloc(100);
    packet[1] = 0x03;
    packet[11] = 0xb3;
    packet[12] = 0xe9;
    packet[17] = 0x12;
    packet[18] = 0x34;

    const denied = decodeSoyalEventPacket(packet);
    assert.equal(denied.logCode, 0x03);
    assert.equal(denied.userAddress, 0);
    assert.equal(denied.rawUserAddress, 0xb3e9);
    assert.equal(denied.tagUid, "0x00001234");
    assert.match(buildSoyalDedupeKey({ deviceId: 86, ...denied }), /\|46057\|0x00001234\|3$/);
    assert.equal(classifySoyalEvent(denied.logCode), "failed");

    packet[1] = 0xfe;
    const unknown = decodeSoyalEventPacket(packet);
    assert.equal(unknown.logCode, 0xfe);
    assert.equal(classifySoyalEvent(unknown.logCode), "unknown");

    packet[1] = 0x0b;
    packet[11] = 0;
    packet[12] = 0;
    const unmatched = decodeSoyalEventPacket(packet);
    assert.equal(unmatched.userAddress, 0);
    assert.equal(classifySoyalEvent(unmatched.logCode), "success");
  });

  it("rejects short packets", () => {
    assert.equal(decodeSoyalEventPacket(Buffer.alloc(50)), null);
  });
});
