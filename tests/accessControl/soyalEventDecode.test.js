const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  decodeSoyalEventPacket,
  classifySoyalResult,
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
    assert.equal(classifySoyalResult(decoded), "success");
    const key = buildSoyalDedupeKey({
      deviceId: 86,
      ...decoded,
    });
    assert.match(key, /^86\|0\|1\|1\|/);
  });

  it("rejects short packets", () => {
    assert.equal(decodeSoyalEventPacket(Buffer.alloc(50)), null);
  });
});
