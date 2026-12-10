const assert = require("node:assert/strict");
const { test } = require("node:test");
const db = require("../../src/database/db");
const link = require("../../src/services/accessControl/soyal/tcpLinkClient");
const devices = require("../../src/services/devices/deviceService");
const memberService = require("../../src/services/personnel/locationMemberService");
const jobs = require("../../src/services/personnel/personSyncJobStore");
const syncJobService = require("../../src/services/personnel/personSyncJobService");
const syncState = require("../../src/services/personnel/personDeviceSyncStateService");
const conflicts = require("../../src/services/personnel/personSyncJobConflictWait");
const operational = require("../../src/services/operationalEvents/operationalEventService");
const vehicle = require("../../src/services/vehicleAccess/vehiclePlateSyncService");
const { encodeTagUid } = require("../../src/services/accessControl/soyal/protocol/eSeriesUserRecord");

test("applying a SOYAL roster commits it, pushes cards in the shared job, and revokes removed cards", async (t) => {
  const system_config = {
    data_source: "soyal",
    entry_soyal_device_id: 86,
    exit_soyal_device_id: 86,
    entry_soyal_node: 1,
    exit_soyal_node: 1,
  };
  const system = { system_type: "people_counting", system_config };
  const person = { id: 51, employee_no: "T051", config: { access_control: { cardNo: "12345" } } };
  let members = [];
  let mapping;
  const controllerCards = new Map();
  let sharedHost = false;
  let hints = [];
  let ignoreWrite = false;
  let ignoreErase = false;
  const commands = [];
  const states = new Map();
  const query = async (sql, params = []) => {
    if (sql.includes("FROM active_locations")) return [{ id: 76 }];
    if (sql.includes("FROM active_location_systems")) {
      if (sql.includes("location_id <>")) return sharedHost ? [{ id: 99 }] : [];
      return sql.includes("'roll_call'") ? [] : [system];
    }
    if (sql.trimStart().startsWith("SELECT id FROM active_persons")) return [{ id: person.id }];
    if (sql.includes("SELECT person_id FROM person_location_access")) {
      return members.map((person_id) => ({ person_id }));
    }
    if (sql.includes("DELETE FROM person_location_access")) { members = []; return []; }
    if (sql.includes("INSERT INTO person_location_access")) { members = [params[0]]; return []; }
    if (sql.includes("COUNT(*)")) return [{ total: members.length }];
    if (sql.includes("FROM person_location_access pla")) return members.length ? [person] : [];
    if (sql.includes("FROM soyal_access_events")) return hints.map((user_address) => ({ user_address }));
    if (sql.includes("SELECT config FROM persons WHERE")) return [person];
    if (sql.includes("INSERT INTO soyal_person_mappings")) {
      mapping = {
        device_id: params[0], user_address: params[1], person_id: params[2], employee_no: person.employee_no,
      };
      return [{ user_address: mapping.user_address }];
    }
    if (sql.includes("UPDATE soyal_person_mappings")) {
      assert.equal(mapping.user_address, params[3]);
      mapping.user_address = params[0];
      return [{ user_address: mapping.user_address }];
    }
    if (sql.includes("DELETE FROM soyal_person_mappings")) { mapping = undefined; return []; }
    if (sql.includes("FROM soyal_person_mappings")) return mapping ? [mapping] : [];
    assert.fail(sql);
  };
  t.mock.method(db, "query", query);
  t.mock.method(db, "transaction", async (run) => run(query));
  t.mock.method(conflicts, "waitForConflictingPersonSyncJobs", async () => {});
  t.mock.method(jobs, "createOrReuseLocationScopedJob", async () => ({ reused: false }));
  t.mock.method(jobs, "replaceWarnings", async () => {});
  t.mock.method(syncState, "getStatesForDevice", async () => states);
  t.mock.method(syncState, "upsertStepState", async ({ employeeNo, status, hash }) => {
    states.set(employeeNo, { card_status: status, card_hash: hash });
  });
  t.mock.method(syncState, "deleteSyncStates", async (_deviceId, employeeNos) => {
    for (const employeeNo of employeeNos) states.delete(employeeNo);
  });
  t.mock.method(vehicle, "reconcileLocationMemberChange", async () => {});
  t.mock.method(operational, "recordEvent", async () => {});
  t.mock.method(devices, "getDeviceById", async () => ({
    device: { id: 86, config: { host: "127.0.0.1", loginUser: "test" } },
  }));
  t.mock.method(link, "sleep", async () => {});
  t.mock.method(link, "invokeProtocolHex", async (_link, { hex }) => {
    const command = hex.slice(0, 2);
    commands.push(command);
    const bytes = Buffer.from(hex, "hex");
    if (command === "87") {
      const address = bytes.readUInt16BE(1);
      const data = Buffer.concat(Array.from({ length: bytes[3] }, (_, index) =>
        controllerCards.get(address + index) ?? Buffer.alloc(24, 0xff)));
      return { parsed: { kind: "data", data } };
    }
    if (command === "84") {
      assert.deepEqual(members, [person.id]);
      if (!ignoreWrite) controllerCards.set(bytes.readUInt16BE(2), bytes.subarray(4));
    } else if (command === "85") {
      assert.deepEqual(members, []);
      if (!ignoreErase) controllerCards.delete(bytes.readUInt16BE(1));
    } else {
      assert.fail(command);
    }
    return { parsed: { kind: "ack" } };
  });
  let resolveCompleted;
  t.mock.method(jobs, "updateJob", async (id, update) => {
    if (update.status === "completed") resolveCompleted({ id, ...update });
  });

  async function apply(next) {
    const completed = new Promise((resolve) => { resolveCompleted = resolve; });
    const response = await memberService.replaceLocationMembers(76, next, { allowSoyal: true });
    const job = await completed;
    assert.equal(response.deviceSync.jobId, job.id);
    return job;
  }

  const granted = await apply([person.id]);
  assert.equal(granted.error, null);
  assert.equal(granted.result.pushed, 1);
  assert.deepEqual(commands, ["87", "84", "87"]);
  assert.equal(mapping.person_id, person.id);
  const [syncedCandidate] = await syncJobService.getSyncCandidatesForLocation(76);
  assert.equal(syncedCandidate.has_card, true);
  assert.equal(syncedCandidate.has_face, false);
  assert.equal(syncedCandidate.last_sync.card.status, "success");

  const revoked = await apply([]);
  assert.equal(revoked.error, null);
  assert.equal(revoked.result.erased, 1);
  assert.deepEqual(commands.slice(-2), ["85", "87"]);
  assert.equal(mapping, undefined);
  assert.equal(states.size, 0);

  const otherCard = Buffer.alloc(24);
  encodeTagUid("54321").copy(otherCard);
  controllerCards.set(1, otherCard);
  const occupied = await apply([person.id]);
  assert.equal(occupied.result.pushed, 1);
  assert.equal(mapping.user_address, 2);
  assert.equal(controllerCards.get(1), otherCard);
  await apply([]);

  const originalCard = Buffer.alloc(24);
  encodeTagUid("12345").copy(originalCard);
  controllerCards.set(514, originalCard);
  hints = [514];
  const reused = await apply([person.id]);
  assert.equal(reused.result.pushed, 1);
  assert.equal(mapping.user_address, 514);
  assert.equal(controllerCards.has(2), false);

  controllerCards.delete(514);
  controllerCards.set(2560, originalCard);
  mapping.user_address = 10;
  const repaired = await apply([person.id]);
  assert.equal(repaired.result.pushed, 1);
  assert.equal(mapping.user_address, 2560);
  assert.equal(controllerCards.has(10), false);

  mapping.user_address = 10;
  ignoreErase = true;
  const notRevoked = await apply([]);
  assert.equal(notRevoked.result.erased, 0);
  assert.equal(notRevoked.result.warnings[0].type, "revoke_failed");
  assert.equal(mapping.user_address, 10);

  ignoreErase = false;
  const legacyRevoked = await apply([]);
  assert.equal(legacyRevoked.result.erased, 1);
  assert.equal(mapping, undefined);
  assert.equal(controllerCards.has(2560), false);

  ignoreWrite = true;
  const notWritten = await apply([person.id]);
  assert.equal(notWritten.result.pushed, 0);
  assert.equal(notWritten.result.warnings[0].type, "verify_mismatch");
  const [failedCandidate] = await syncJobService.getSyncCandidatesForLocation(76);
  assert.equal(failedCandidate.last_sync.card.status, "failed");

  sharedHost = true;
  const commandCount = commands.length;
  const blocked = await apply([person.id]);
  assert.ok(blocked.error);
  assert.equal(commands.length, commandCount);

  const platformOnly = await memberService.replaceLocationMembers(76, [person.id]);
  assert.equal(platformOnly.deviceSync, undefined);
  assert.equal(commands.length, commandCount);
});
