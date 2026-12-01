/**
 * 門禁 heartbeat 補收跨批續撈條件
 *
 *   node tests/accessControl/accessEventCatchupContinue.test.js
 */
const assert = require("node:assert/strict");
const {
  shouldContinueHeartbeatRound,
  MAX_CATCHUP_SPAN,
} = require("../../src/services/accessControl/isapiAccessEventCatchupService");

assert.equal(
  shouldContinueHeartbeatRound({
    matched: 0,
    maxSerialInBatch: null,
    endSerialNo: 299,
  }),
  false,
);

assert.equal(
  shouldContinueHeartbeatRound({
    matched: MAX_CATCHUP_SPAN,
    maxSerialInBatch: 299,
    endSerialNo: 299,
  }),
  true,
);

assert.equal(
  shouldContinueHeartbeatRound({
    matched: 10,
    maxSerialInBatch: 299,
    endSerialNo: 299,
  }),
  true,
);

assert.equal(
  shouldContinueHeartbeatRound({
    matched: 10,
    maxSerialInBatch: 50,
    endSerialNo: 299,
  }),
  false,
);

console.log("accessEventCatchupContinue.test.js ok");
