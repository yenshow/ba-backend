const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizePeopleCountingDataSource,
  DATA_SOURCE,
} = require("../../src/services/peopleCounting/peopleCountingConfig");
const {
  validateLocationData,
} = require("../../src/services/peopleCounting/peopleCountingValidation");

describe("peopleCounting dataSource normalize", () => {
  it("keeps soyal instead of falling back to yscp", () => {
    assert.equal(normalizePeopleCountingDataSource("soyal"), DATA_SOURCE.SOYAL);
    assert.equal(
      normalizePeopleCountingDataSource("isapi_camera"),
      DATA_SOURCE.ISAPI_CAMERA,
    );
    assert.equal(
      normalizePeopleCountingDataSource("access_control"),
      DATA_SOURCE.ACCESS_CONTROL,
    );
    assert.equal(normalizePeopleCountingDataSource(undefined), DATA_SOURCE.YSCP);
  });
});

describe("peopleCounting validateLocationData soyal", () => {
  it("accepts soyal without treating it as YSCP", () => {
    assert.doesNotThrow(() =>
      validateLocationData(
        {
          name: "大門口",
          zoneId: 1,
          dataSource: "soyal",
          entrySoyalDeviceId: 10,
          exitSoyalDeviceId: 10,
          entrySoyalArea: 0,
          entrySoyalNode: 1,
          entrySoyalDoor: 1,
          entrySoyalIoBank: "Main",
          exitSoyalArea: 0,
          exitSoyalNode: 2,
          exitSoyalDoor: 1,
          exitSoyalIoBank: "Main",
        },
        false,
      ),
    );
  });

  it("rejects soyal when entry/exit endpoints collide", () => {
    assert.throws(
      () =>
        validateLocationData(
          {
            name: "大門口",
            zoneId: 1,
            dataSource: "soyal",
            entrySoyalDeviceId: 10,
            exitSoyalDeviceId: 10,
            entrySoyalArea: 0,
            entrySoyalNode: 1,
            entrySoyalDoor: 1,
            exitSoyalArea: 0,
            exitSoyalNode: 1,
            exitSoyalDoor: 1,
          },
          false,
        ),
      /入口與出口/,
    );
  });
});

describe("peopleCounting validateLocationData access_control", () => {
  it("accepts entry-only (exit optional)", () => {
    assert.doesNotThrow(() =>
      validateLocationData(
        {
          name: "側門",
          zoneId: 1,
          dataSource: "access_control",
          entryDeviceIds: [11],
          exitDeviceIds: [],
        },
        false,
      ),
    );
  });

  it("allows clearing exit devices on update", () => {
    assert.doesNotThrow(() =>
      validateLocationData(
        {
          name: "側門",
          zoneId: 1,
          dataSource: "access_control",
          entryDeviceIds: [11],
          exitDeviceIds: [],
        },
        true,
      ),
    );
  });

  it("rejects empty entry devices", () => {
    assert.throws(
      () =>
        validateLocationData(
          {
            name: "側門",
            zoneId: 1,
            dataSource: "access_control",
            entryDeviceIds: [],
            exitDeviceIds: [12],
          },
          false,
        ),
      /門禁入口設備/,
    );
  });

  it("rejects overlapping entry/exit devices", () => {
    assert.throws(
      () =>
        validateLocationData(
          {
            name: "側門",
            zoneId: 1,
            dataSource: "access_control",
            entryDeviceIds: [11],
            exitDeviceIds: [11],
          },
          false,
        ),
      /同一個設備/,
    );
  });
});
