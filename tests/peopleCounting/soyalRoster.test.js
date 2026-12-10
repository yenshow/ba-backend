const assert = require("node:assert/strict");
const { test } = require("node:test");
const db = require("../../src/database/db");
const personnelService = require("../../src/services/personnel/personnelService");
const soyalProvider = require("../../src/services/peopleCounting/providers/soyalProvider");

test("701 shows assigned groups and members before the first access event", async (t) => {
  t.mock.method(db, "query", async (sql) => {
    assert.match(sql, /FROM soyal_access_events/);
    return sql.includes("COUNT(*)") ? [{ cnt: 0 }] : [];
  });
  t.mock.method(personnelService, "getPersonsWithAccessByLocationId", async (id) => {
    assert.equal(id, 76);
    return [
      { id: 1, employee_no: "T001", full_name: "Tester One", person_group_id: 21, group_name: "Test" },
      { id: 2, employee_no: "T002", full_name: "Tester Two", person_group_id: null },
    ];
  });

  const site = await soyalProvider.getSiteData(76, {});
  assert.deepEqual(site.units, [
    { id: 21, name: "Test", currentCount: 0, totalCount: 1 },
    { id: 0, name: "未分組", currentCount: 0, totalCount: 1 },
  ]);
  const grouped = await soyalProvider.getUnitPersonnel(21, 76, {});
  assert.equal(grouped.personnel.length, 1);
  assert.equal(grouped.personnel[0].employeeId, "T001");
  assert.equal(grouped.personnel[0].isInside, false);
  assert.equal(grouped.entryCount, 0);

  const ungrouped = await soyalProvider.getUnitPersonnel(0, 76, {});
  assert.equal(ungrouped.personnel[0].employeeId, "T002");
  assert.deepEqual(await soyalProvider.getUnitPersonnel(99, 76, {}), {
    personnel: [], entryCount: 0, exitCount: 0,
  });
});

test("701 denies an invalid card even if a legacy row has a person and direction", async (t) => {
  const timestamp = new Date().toISOString();
  const granted = {
    id: 1, log_code: 0x0b, direction: "entry", event_time: timestamp,
    payload: { employeeNoString: " T001 " }, payload_employee_no: " T001 ",
  };
  const denied = {
    id: 2, log_code: 0x03, direction: "exit", employee_no: "T001", event_time: timestamp,
  };
  t.mock.method(db, "query", async (sql, params) => {
    if (sql.includes("FROM persons p")) return [];
    assert.match(sql, /FROM soyal_access_events/);
    const transitionsOnly = sql.includes("AND log_code = ?");
    if (transitionsOnly) {
      assert.equal(params[3], 0x0b);
      assert.doesNotMatch(sql, /COUNT\(\*\)/);
    }
    const rows = transitionsOnly ? [granted] : [denied, granted];
    return sql.includes("COUNT(*)") ? [{ cnt: rows.length }] : rows;
  });
  t.mock.method(personnelService, "getPersonsWithAccessByLocationId", async () => []);

  const { logs, total } = await soyalProvider.getSiteLogs(76, {});
  assert.equal(total, 2);
  assert.deepEqual(logs.map(({ eventType, eventLabel }) => [eventType, eventLabel]), [
    ["failed", "失敗"],
    ["entry", "進入"],
  ]);
  const { entryCount, exitCount, currentCount } = await soyalProvider.getSiteData(76, {});
  assert.deepEqual({ entryCount, exitCount, currentCount }, {
    entryCount: 1, exitCount: 0, currentCount: 1,
  });
});
