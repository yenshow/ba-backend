const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  parseControllerStatusRows,
  parseControllerIoRows,
} = require("../../src/services/accessControl/soyal/tcpLinkClient");
const {
  toStoredSoyalLink,
  extractEnabledSoyalMapping,
  normalizeIoBank,
} = require("../../src/services/accessControl/soyal/soyalMappingUtils");

describe("soyal TCP-Link parse", () => {
  it("parses 1001 PollNode/Online for single node", () => {
    const rows = parseControllerStatusRows(
      [
        {
          Area: 0,
          "Start Node": 1,
          "End Node": 1,
          PollNode: "1",
          Online: "0",
          CtlCode: "0xFF",
          NetFamily: "0x0B",
        },
      ],
      1,
      1,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].polled, true);
    assert.equal(rows[0].online, false);
    assert.equal(rows[0].ctlCode, "0xFF");
  });

  it("parses online controller and Main/WG io", () => {
    const status = parseControllerStatusRows(
      [
        {
          Area: 0,
          "Start Node": 1,
          "End Node": 1,
          PollNode: "1",
          Online: "1",
          CtlCode: "0xC1",
          NetFamily: "0x16",
        },
      ],
      1,
      1,
    );
    assert.equal(status[0].online, true);

    const io = parseControllerIoRows([
      {
        Area: 0,
        Node: 1,
        Main: { Door: "Open", "Door Relay": "Off", Alarming: "Off" },
        WG: { Door: "Open", "Door Relay": "Off", Alarming: "Off" },
      },
    ]);
    assert.equal(io[0].main.door, true);
    assert.equal(io[0].wg.doorRelay, false);
  });

  it("parses the station and both channels from the live 1003 response format", () => {
    const [station] = parseControllerIoRows([{
      Area: 0,
      Array: [{
        Node: 1,
        SubArray: [
          { SubNode: "Main", Door: "Open, ", "Door Relay": "Off,", Alarming: "Off," },
          { SubNode: "WG", Door: "Closed, ", "Door Relay": "On,", Alarming: "Off," },
        ],
      }],
    }]);
    assert.equal(station.node, 1);
    assert.deepEqual(station.main, { door: true, doorRelay: false, alarming: false });
    assert.deepEqual(station.wg, { door: false, doorRelay: true, alarming: false });
  });
});

describe("soyal mapping utils", () => {
  it("normalizes io bank and omits unset link", () => {
    assert.equal(normalizeIoBank("wg"), "WG");
    assert.equal(toStoredSoyalLink({}), null);
    assert.deepEqual(
      toStoredSoyalLink({ soyalLink: { enabled: true, area: 0, node: 1, ioBank: "WG" } }),
      { enabled: true, area: 0, node: 1, door: 1, io_bank: "WG" },
    );
    assert.equal(
      extractEnabledSoyalMapping({ soyal_link: { enabled: false, node: 1 } }),
      null,
    );
  });
});
