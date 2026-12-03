/**
 * 門禁機跨地點排他：純邏輯
 *
 *   node --test tests/location/accessControlDeviceExclusivity.test.js
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  normalizeDeviceIdList,
  rosterDeviceIdsFromStoredConfig,
  rosterDeviceIdsFromApiSystems,
  findAccessControlDeviceConflict,
  assertPayloadAccessControlDeviceExclusivity,
} = require("../../src/services/location/accessControlDeviceExclusivity");

test("normalizeDeviceIdList：去重與過濾", () => {
  assert.deepEqual(normalizeDeviceIdList([6, "6", 0, -1, "x", 82]), [6, 82]);
});

test("rosterDeviceIdsFromStoredConfig：僅 access_control 計入", () => {
  assert.deepEqual(
    rosterDeviceIdsFromStoredConfig("people_counting", {
      data_source: "isapi_camera",
      entry_device_ids: [6],
      exit_device_ids: [82],
    }),
    [],
  );
  assert.deepEqual(
    rosterDeviceIdsFromStoredConfig("people_counting", {
      data_source: "access_control",
      entry_device_ids: [82],
      exit_device_ids: [6],
    }),
    [82, 6],
  );
  assert.deepEqual(
    rosterDeviceIdsFromStoredConfig("roll_call", { device_ids: [6, 6] }),
    [6],
  );
});

test("rosterDeviceIdsFromApiSystems：從 camel systems 取設備", () => {
  assert.deepEqual(
    rosterDeviceIdsFromApiSystems([
      {
        systemType: "people_counting",
        config: {
          dataSource: "access_control",
          entryDeviceIds: [82],
          exitDeviceIds: [6],
        },
      },
    ]),
    [82, 6],
  );
  assert.deepEqual(
    rosterDeviceIdsFromApiSystems([
      {
        systemType: "people_counting",
        config: { dataSource: "isapi_camera", entryDeviceIds: [1] },
      },
    ]),
    [],
  );
});

test("findAccessControlDeviceConflict：忽略指定地點與非 access_control", () => {
  const rows = [
    {
      location_id: 127,
      location_name: "倉庫測試",
      system_type: "people_counting",
      system_config: {
        data_source: "access_control",
        entry_device_ids: [80],
        exit_device_ids: [6],
      },
    },
    {
      location_id: 54,
      location_name: "大門口",
      system_type: "people_counting",
      system_config: {
        data_source: "isapi_camera",
        entry_device_ids: [6],
        exit_device_ids: [],
      },
    },
    {
      location_id: 275,
      location_name: "宿舍門口",
      system_type: "roll_call",
      system_config: { device_ids: [6] },
    },
  ];

  assert.equal(
    findAccessControlDeviceConflict([6], rows, { ignoreLocationIds: [127, 275] }),
    null,
  );
  const hit = findAccessControlDeviceConflict([6], rows, {
    ignoreLocationIds: [127],
  });
  assert.equal(hit?.locationName, "宿舍門口");
  assert.equal(hit?.deviceId, 6);
});

test("assertPayloadAccessControlDeviceExclusivity：同批互斥", async () => {
  const query = async () => [];
  await assert.rejects(
    () =>
      assertPayloadAccessControlDeviceExclusivity(query, [
        {
          id: 276,
          name: "辦公區",
          systems: [
            {
              systemType: "people_counting",
              config: {
                dataSource: "access_control",
                entryDeviceIds: [82],
                exitDeviceIds: [6],
              },
            },
          ],
        },
        {
          id: 127,
          name: "倉庫測試",
          systems: [
            {
              systemType: "people_counting",
              config: {
                dataSource: "access_control",
                entryDeviceIds: [80],
                exitDeviceIds: [6],
              },
            },
          ],
        },
      ]),
    (err) => {
      assert.match(String(err?.message || err), /不可同時綁定/);
      return true;
    },
  );
});

test("assertPayloadAccessControlDeviceExclusivity：同批釋放後可改綁", async () => {
  const rows = [
    {
      location_id: 127,
      location_name: "倉庫測試",
      system_type: "people_counting",
      system_config: {
        data_source: "access_control",
        exit_device_ids: [6],
      },
    },
  ];
  const query = async (sql) => {
    if (String(sql).includes("pg_advisory_xact_lock")) return [];
    return rows;
  };
  await assertPayloadAccessControlDeviceExclusivity(query, [
    {
      id: 276,
      name: "辦公區",
      systems: [
        {
          systemType: "people_counting",
          config: {
            dataSource: "access_control",
            entryDeviceIds: [82],
            exitDeviceIds: [6],
          },
        },
      ],
    },
    {
      id: 127,
      name: "倉庫測試",
      systems: [
        {
          systemType: "people_counting",
          config: {
            dataSource: "access_control",
            entryDeviceIds: [80],
            exitDeviceIds: [99],
          },
        },
      ],
    },
  ]);
});

test("buildSystemConfig：非 access_control 清空 entry/exit device ids", () => {
  const { buildSystemConfig } = require("../../src/services/location/locationSystemOps");
  const stored = buildSystemConfig("people_counting", {
    dataSource: "isapi_camera",
    entryDeviceIds: [6],
    exitDeviceIds: [82],
    cameraDeviceIds: [10],
  });
  assert.deepEqual(stored.entry_device_ids, []);
  assert.deepEqual(stored.exit_device_ids, []);
  assert.deepEqual(stored.camera_device_ids, [10]);
});

test("buildSystemConfig：非 isapi_camera 清空攝影機 device ids", () => {
  const { buildSystemConfig } = require("../../src/services/location/locationSystemOps");
  const stored = buildSystemConfig("people_counting", {
    dataSource: "access_control",
    entryDeviceIds: [82],
    exitDeviceIds: [6],
    cameraDeviceIds: [10],
    entryCameraDeviceIds: [11],
    exitCameraDeviceIds: [12],
  });
  assert.deepEqual(stored.camera_device_ids, []);
  assert.deepEqual(stored.entry_camera_device_ids, []);
  assert.deepEqual(stored.exit_camera_device_ids, []);
  assert.deepEqual(stored.entry_device_ids, [82]);
  assert.deepEqual(stored.exit_device_ids, [6]);
});
