/**
 * 連動復歸語意（不連 DB／Modbus）：成功 trigger 才排程、剩餘需求決定是否寫反相
 *
 *   node tests/alerts/alertLinkageJobs.logic.test.js
 */
const assert = require("node:assert/strict");

/**
 * 純函式版：與 alertLinkageService.executeRevertJob 決策對齊
 * @param {{ assertedValue: boolean, revertValue: boolean }} job
 * @param {Array<{ do_value: boolean }>} remainingDemands 其他仍有效需求（已排除本警報）
 */
const decideRevertWrite = (job, remainingDemands) => {
  if (remainingDemands.length > 0) {
    const remainingValue = Boolean(
      remainingDemands[remainingDemands.length - 1].do_value,
    );
    if (remainingValue === Boolean(job.assertedValue)) {
      return { action: "supersede", writeValue: null };
    }
    return { action: "write_remaining", writeValue: remainingValue };
  }
  return { action: "revert", writeValue: Boolean(job.revertValue) };
};

const run = () => {
  const jobOn = { assertedValue: true, revertValue: false };

  assert.deepEqual(decideRevertWrite(jobOn, []), {
    action: "revert",
    writeValue: false,
  });

  assert.deepEqual(
    decideRevertWrite(jobOn, [{ do_value: true }]),
    { action: "supersede", writeValue: null },
    "另有警報仍要求 ON → 不寫反相",
  );

  assert.deepEqual(
    decideRevertWrite(jobOn, [{ do_value: false }]),
    { action: "write_remaining", writeValue: false },
    "剩餘需求要 OFF → 寫剩餘值",
  );

  // 觸發失敗不應建立 job：由呼叫端以 writeDo.success 閘控（此處驗證契約假設）
  const shouldScheduleAutoOff = (writeSuccess, autoOffSeconds, alertId) =>
    Boolean(writeSuccess) &&
    Number.isInteger(Number(autoOffSeconds)) &&
    Number(autoOffSeconds) > 0 &&
    alertId != null;

  assert.equal(shouldScheduleAutoOff(false, 30, 1), false);
  assert.equal(shouldScheduleAutoOff(true, 0, 1), false);
  assert.equal(shouldScheduleAutoOff(true, 30, null), false);
  assert.equal(shouldScheduleAutoOff(true, 30, 1), true);

  console.log("alertLinkageJobs.logic.test.js: ok");
};

run();
