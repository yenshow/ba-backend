const assert = require("node:assert/strict");
const { after, beforeEach, describe, it } = require("node:test");
const Module = require("node:module");

const device = { id: 9, type_code: "access_control", config: { is_soyal_link: true } };
const makeBinding = (role, area, node, door, ioBank) => ({
  deviceId: 9,
  locationId: 17,
  systemId: 23,
  role,
  area,
  node,
  door,
  systemConfig: {
    [`${role}_soyal_area`]: area,
    [`${role}_soyal_node`]: node,
    [`${role}_soyal_door`]: door,
    [`${role}_soyal_io_bank`]: ioBank,
  },
});
const selectedExit = { locationId: 17, role: "exit", area: 4, node: 12, door: 2, ioBank: "WG" };

let bindings, writes, events, writeError;
const stubs = new Map([
  ["../devices/deviceService", { getDeviceById: async () => ({ device }) }],
  ["../devices/deviceEnabledFilter", { isDeviceEnableFeatureActive: () => true }],
  ["../../utils/deviceConfigCrypto", { materializeDeviceConfig: (value) => value }],
  ["./soyal/soyalConfigService", {
    configFromDeviceRow: () => ({ host: "fixture", loginUser: "test" }),
    toLinkOptions: (value) => value,
  }],
  ["./soyal/soyalLocationResolver", {
    loadSoyalLocationBindings: async (options) => {
      assert.deepEqual(options, { force: true });
      return bindings;
    },
  }],
  ["./soyal/tcpLinkClient", {
    setControllerOutput: async (_, output) => {
      writes.push(output);
      if (writeError) throw writeError;
    },
  }],
  ["../operationalEvents/operationalEventService", { recordEvent: (event) => events.push(event) }],
  ["../operationalEvents/operationalEventCopy", { summaryAccessDoorControlWrite: () => "" }],
  ["../operationalEvents/operationalEventPlaceContext", {}],
  ["../peopleCounting/accessEventCameraResolver", {}],
  ["../websocket/websocketService", { emitIsapiAccessEvent: () => {} }],
  ["../isapi/isapiEventBackfillCommon", {}],
  ["./isapiClient", {}],
  ["form-data", {}],
]);
const load = Module._load;
Module._load = function (request, parent, ...args) {
  if (parent?.filename.endsWith("accessControlService.js") && stubs.has(request)) {
    return stubs.get(request);
  }
  return load.call(this, request, parent, ...args);
};
const { controlRemoteDoor } = require("../../src/services/accessControl/accessControlService");
after(() => { Module._load = load; });

describe("701 door output selection", () => {
  beforeEach(() => {
    bindings = [makeBinding("entry", 3, 11, 2, "Main"), makeBinding("exit", 4, 12, 2, "WG")];
    writes = [];
    events = [];
    writeError = null;
  });

  it("sends the chosen exit, including its configured door, and audits the same output", async () => {
    const result = await controlRemoteDoor(9, { cmd: "open", soyalEndpoint: selectedExit });
    assert.deepEqual(writes, [{ area: 4, node: 12, point: 1, state: true, pulse: true }]);
    assert.equal(result.status, "command_acked");
    const [event] = events;
    assert.equal(event.location_id, 17);
    assert.equal(event.system_id, 23);
    assert.deepEqual(event.payload, {
      cmd: "open", success: true, source: "soyal", accessDeviceId: 9,
      area: 4, node: 12, point: 1, doorNo: 2, deviceRole: "exit", ioBank: "WG",
    });
  });

  it("uses the same selected output for close and for its failure audit", async () => {
    writeError = new Error("timeout");
    await assert.rejects(controlRemoteDoor(9, { cmd: "close", soyalEndpoint: selectedExit }), /timeout/);
    assert.deepEqual(writes, [{ area: 4, node: 12, point: 1, state: false, pulse: false }]);
    assert.equal(events[0].payload.success, false);
    assert.equal(events[0].payload.point, 1);
    assert.equal(events[0].payload.deviceRole, "exit");
  });

  it("rejects missing, stale, and device-wide requests before writing", async () => {
    for (const soyalEndpoint of [undefined, { ...selectedExit, locationId: 18 }, { ...selectedExit, door: 1 }]) {
      await assert.rejects(controlRemoteDoor(9, { cmd: "open", soyalEndpoint }));
    }
    delete bindings[1].systemConfig.exit_soyal_door;
    await assert.rejects(controlRemoteDoor(9, { cmd: "open", soyalEndpoint: selectedExit }));
    assert.deepEqual(writes, []);
  });

  it("rejects duplicate bindings and a shared physical output across locations", async () => {
    const [, exit] = bindings;
    bindings.push({ ...exit, systemId: 24 });
    await assert.rejects(controlRemoteDoor(9, { cmd: "open", soyalEndpoint: selectedExit }));
    bindings[2].locationId = 18;
    await assert.rejects(controlRemoteDoor(9, { cmd: "open", soyalEndpoint: selectedExit }));
    assert.deepEqual(writes, []);
  });
});
