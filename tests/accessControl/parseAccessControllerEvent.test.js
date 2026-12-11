/**
 * 門禁 subscribe JSON：讀卡機 AccessControllerEvent 須保留 cardNo，並與人臉同一套過濾。
 *
 *   node tests/accessControl/parseAccessControllerEvent.test.js
 */
const assert = require("node:assert/strict");
const {
  parseEventJson,
  isProcessableEvent,
} = require("../../src/services/accessControl/isapiSubscribeService");
const {
  resolveVerifyMethodKey,
  normalizeMaskKey,
  resolveMaskLabel,
  resolveMaskCode,
  resolveAlcoholConcentration,
  formatAlcoholConcentrationDisplay,
} = require("../../src/services/peopleCounting/accessControlLogLabels");
const {
  toAcsEventPayload,
} = require("../../src/services/accessControl/isapiAcsEventQuery");

const heartbeat = parseEventJson(`{
  "ipAddress": "192.168.2.210",
  "eventType": "heartBeat",
  "eventState": "active",
  "eventDescription": "heartBeat"
}`);
assert.equal(String(heartbeat.eventType).toLowerCase(), "heartbeat");
assert.equal(isProcessableEvent(heartbeat.AccessControllerEvent), false);

const cardJson = `{
  "ipAddress": "192.168.2.210",
  "portNo": 80,
  "protocol": "HTTP",
  "macAddress": "4c:ea:41:30:11:c2",
  "dateTime": "2026-10-30T16:25:20+08:00",
  "eventType": "AccessControllerEvent",
  "eventState": "active",
  "AccessControllerEvent": {
    "majorEventType": 5,
    "subEventType": 1,
    "employeeNoString": "A0002",
    "name": "",
    "cardNo": "0521778153",
    "cardReaderNo": 1,
    "doorNo": 1,
    "serialNo": 521,
    "currentVerifyMode": "card"
  }
}`;
const card = parseEventJson(cardJson);
assert.equal(card.eventType, "AccessControllerEvent");
assert.equal(card.employeeNoString, "A0002");
assert.equal(card.cardNo, "0521778153");
assert.equal(card.AccessControllerEvent.majorEventType, 5);
assert.equal(card.AccessControllerEvent.subEventType, 1);
assert.equal(card.AccessControllerEvent.cardNo, "0521778153");
assert.equal(card.AccessControllerEvent.doorNo, 1);
assert.equal(card.AccessControllerEvent.serialNo, 521);
assert.equal(card.serialNo, 521);
assert.equal(isProcessableEvent(card.AccessControllerEvent), true);
assert.equal(resolveVerifyMethodKey(card.AccessControllerEvent), "card");

const face = parseEventJson(`{
  "eventType": "AccessControllerEvent",
  "dateTime": "2026-10-30T16:25:20+08:00",
  "AccessControllerEvent": {
    "majorEventType": 5,
    "subEventType": 75,
    "employeeNoString": "B0119",
    "name": "測試"
  }
}`);
assert.equal(isProcessableEvent(face.AccessControllerEvent), true);
assert.equal(resolveVerifyMethodKey(face.AccessControllerEvent), "face");

const lock = parseEventJson(`{
  "eventType": "AccessControllerEvent",
  "AccessControllerEvent": { "majorEventType": 5, "subEventType": 21 }
}`);
assert.equal(isProcessableEvent(lock.AccessControllerEvent), false);

const cardMinor = parseEventJson(`{
  "eventType": "AccessControllerEvent",
  "dateTime": "2026-10-30T17:06:46+08:00",
  "AccessControllerEvent": {
    "major": 5,
    "minor": 1,
    "employeeNoString": "A0002",
    "cardNo": "0521778153"
  }
}`);
assert.equal(cardMinor.AccessControllerEvent.majorEventType, 5);
assert.equal(cardMinor.AccessControllerEvent.subEventType, 1);
assert.equal(cardMinor.cardNo, "0521778153");
assert.equal(isProcessableEvent(cardMinor.AccessControllerEvent), true);
assert.equal(resolveVerifyMethodKey(cardMinor.AccessControllerEvent), "card");

assert.equal(normalizeMaskKey("yes"), "yes");
assert.equal(normalizeMaskKey("YES"), "yes");
assert.equal(normalizeMaskKey("no"), "no");
assert.equal(normalizeMaskKey("unknown"), null);
assert.equal(normalizeMaskKey(""), null);
assert.equal(normalizeMaskKey(null), null);
assert.equal(resolveMaskLabel({ mask: "yes" }), "有");
assert.equal(resolveMaskLabel({ mask: "no" }), "無");
assert.equal(resolveMaskLabel({ mask: "unknown" }), null);
assert.equal(resolveMaskLabel({}), null);
assert.equal(resolveMaskCode({ mask: "yes" }), "Y");
assert.equal(resolveMaskCode({ mask: "no" }), "N");
assert.equal(resolveMaskCode({ mask: "unknown" }), null);
assert.equal(resolveMaskCode({}), null);

const faceWithMask = parseEventJson(`{
  "eventType": "AccessControllerEvent",
  "dateTime": "2026-10-30T16:25:20+08:00",
  "AccessControllerEvent": {
    "majorEventType": 5,
    "subEventType": 75,
    "employeeNoString": "B0119",
    "name": "測試",
    "mask": "yes"
  }
}`);
assert.equal(faceWithMask.AccessControllerEvent.mask, "yes");
assert.equal(resolveMaskLabel(faceWithMask.AccessControllerEvent), "有");

const catchupPayload = toAcsEventPayload({
  major: 5,
  minor: 75,
  employeeNoString: "B0119",
  name: "測試",
  serialNo: 99,
  mask: "no",
});
assert.equal(catchupPayload.mask, "no");
assert.equal(resolveMaskLabel(catchupPayload), "無");
const catchupUnknown = toAcsEventPayload({
  major: 5,
  minor: 1,
  employeeNoString: "A1",
  mask: "unknown",
});
assert.equal(catchupUnknown.mask, "unknown");
assert.equal(resolveMaskLabel(catchupUnknown), null);

assert.equal(resolveAlcoholConcentration({}), null);
assert.equal(
  resolveAlcoholConcentration({ alcoholDetectionInfo: { result: "normal" } }),
  null,
);
const alcoholOk = resolveAlcoholConcentration({
  alcoholDetectionInfo: {
    result: "drinking",
    concentrationInfo: {
      concentrationUnitType: "mg/L",
      concentrationValue: 12,
    },
  },
});
assert.deepEqual(alcoholOk, { value: 12, unit: "mg/L" });
assert.equal(formatAlcoholConcentrationDisplay(alcoholOk), "12 mg/L");
const alcoholNoUnit = resolveAlcoholConcentration({
  alcoholDetectionInfo: {
    concentrationInfo: {
      concentrationUnitType: "unknown",
      concentrationValue: "3.5",
    },
  },
});
assert.deepEqual(alcoholNoUnit, { value: 3.5, unit: null });
assert.equal(formatAlcoholConcentrationDisplay(alcoholNoUnit), "3.5");
assert.equal(
  resolveAlcoholConcentration({
    alcoholDetectionInfo: {
      concentrationInfo: { concentrationValue: "x" },
    },
  }),
  null,
);

const catchupAlcohol = toAcsEventPayload({
  major: 5,
  minor: 2078,
  employeeNoString: "B0119",
  name: "測試",
  serialNo: 100,
  alcoholDetectionInfo: {
    result: "drinking",
    concentrationInfo: {
      concentrationUnitType: "mg/100ml",
      concentrationValue: 20,
    },
  },
});
assert.equal(catchupAlcohol.subEventType, 2078);
assert.deepEqual(catchupAlcohol.alcoholDetectionInfo, {
  result: "drinking",
  concentrationInfo: {
    concentrationUnitType: "mg/100ml",
    concentrationValue: 20,
  },
});
assert.deepEqual(resolveAlcoholConcentration(catchupAlcohol), {
  value: 20,
  unit: "mg/100ml",
});

console.log("parseAccessControllerEvent.test.js ok");
