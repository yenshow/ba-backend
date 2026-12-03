const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  toStoredSoyalBindings,
  listEnabledSoyalEndpoints,
  soyalEndpointKey,
  extractEnabledSoyalMapping,
  toStoredSoyalLink,
} = require("../../src/services/accessControl/soyal/soyalMappingUtils");
const {
  findSoyalEndpointConflict,
} = require("../../src/services/location/soyalEndpointExclusivity");

describe("soyalMappingUtils bindings", () => {
  it("toStoredSoyalBindings writes shared host + entry/exit fields for dataSource=soyal", () => {
    const stored = toStoredSoyalBindings({
      dataSource: "soyal",
      entrySoyalDeviceId: 10,
      exitSoyalDeviceId: 11,
      entrySoyalArea: 0,
      entrySoyalNode: 1,
      entrySoyalDoor: 1,
      entrySoyalIoBank: "WG",
      exitSoyalArea: 0,
      exitSoyalNode: 2,
      exitSoyalDoor: 1,
      exitSoyalIoBank: "Main",
    });
    assert.equal(stored.entry_soyal_device_id, 10);
    assert.equal(stored.exit_soyal_device_id, 10);
    assert.equal(stored.entry_soyal_node, 1);
    assert.equal(stored.exit_soyal_node, 2);
    assert.equal(stored.entry_soyal_io_bank, "WG");
    assert.equal(stored.soyal_link, null);
  });

  it("toStoredSoyalBindings clears bindings when not soyal", () => {
    const stored = toStoredSoyalBindings({ dataSource: "access_control" });
    assert.equal(stored.entry_soyal_device_id, null);
    assert.equal(stored.exit_soyal_node, null);
    assert.equal(stored.soyal_link, null);
  });

  it("listEnabledSoyalEndpoints reads soyal data_source", () => {
    const list = listEnabledSoyalEndpoints({
      data_source: "soyal",
      entry_soyal_device_id: 5,
      entry_soyal_area: 0,
      entry_soyal_node: 3,
      entry_soyal_door: 1,
      entry_soyal_io_bank: "Main",
      exit_soyal_device_id: 5,
      exit_soyal_area: 0,
      exit_soyal_node: 4,
      exit_soyal_door: 1,
      exit_soyal_io_bank: "WG",
    });
    assert.equal(list.length, 2);
    assert.equal(list[0].node, 3);
    assert.equal(list[1].ioBank, "WG");
  });

  it("extractEnabledSoyalMapping still reads legacy soyal_link", () => {
    const mapping = extractEnabledSoyalMapping({
      soyal_link: { enabled: true, area: 1, node: 2, door: 1, io_bank: "WG" },
    });
    assert.deepEqual(mapping, {
      enabled: true,
      deviceId: null,
      area: 1,
      node: 2,
      door: 1,
      ioBank: "WG",
    });
  });

  it("toStoredSoyalLink keeps legacy shape", () => {
    const stored = toStoredSoyalLink({
      soyalLink: { enabled: true, area: 0, node: 1, door: 1, ioBank: "Main" },
    });
    assert.equal(stored.enabled, true);
    assert.equal(stored.node, 1);
  });

  it("soyalEndpointKey is device+area+node+door", () => {
    assert.equal(
      soyalEndpointKey({ deviceId: 1, area: 0, node: 1, door: 1 }),
      "1:0:1:1",
    );
  });
});

describe("soyalEndpointExclusivity", () => {
  it("findSoyalEndpointConflict detects cross-location reuse", () => {
    const own = [{ deviceId: 9, area: 0, node: 1, door: 1, ioBank: "Main" }];
    const rows = [
      {
        location_id: 2,
        location_name: "B門",
        system_type: "people_counting",
        system_config: {
          data_source: "soyal",
          entry_soyal_device_id: 9,
          entry_soyal_area: 0,
          entry_soyal_node: 1,
          entry_soyal_door: 1,
          entry_soyal_io_bank: "WG",
        },
      },
    ];
    const conflict = findSoyalEndpointConflict(own, rows, {
      ignoreLocationIds: [1],
    });
    assert.equal(conflict?.locationName, "B門");
  });
});
