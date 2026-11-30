/**
 * 警報規則範圍／優先序（alertRuleService）
 *
 *   node tests/alerts/alertRuleScope.test.js
 */
const assert = require("node:assert/strict");
const {
  ruleAppliesToScope,
  ruleAppliesToAnyScope,
  ruleSpecificityScore,
  compareRulesBySpecificity,
  pickMostSpecificRule,
  filterAndSortRulesForScope,
} = require("../../src/services/alerts/alertRuleService");

const scopeA = { systemId: 10, locationId: 100, zoneId: 1 };
const scopeB = { systemId: 20, locationId: 200, zoneId: 2 };

const run = () => {
  assert.equal(ruleAppliesToScope({ target_type: null }, scopeA), true);
  assert.equal(ruleAppliesToScope({ target_type: "", target_id: null }, scopeA), true);
  assert.equal(
    ruleAppliesToScope({ target_type: "zone", target_id: 1 }, scopeA),
    true,
  );
  assert.equal(
    ruleAppliesToScope({ target_type: "zone", target_id: 1 }, scopeB),
    false,
  );
  assert.equal(
    ruleAppliesToScope({ target_type: "location", target_id: 100 }, scopeA),
    true,
  );
  assert.equal(
    ruleAppliesToScope({ target_type: "system", target_id: 10 }, scopeA),
    true,
  );
  assert.equal(
    ruleAppliesToScope({ target_type: "system", target_id: 10 }, scopeB),
    false,
  );

  assert.equal(ruleAppliesToAnyScope({ target_type: "zone", target_id: 1 }, []), false);
  assert.equal(ruleAppliesToAnyScope({ target_type: null }, []), true);
  assert.equal(
    ruleAppliesToAnyScope({ target_type: "zone", target_id: 2 }, [scopeA, scopeB]),
    true,
  );

  assert.equal(ruleSpecificityScore({ target_type: "system" }), 4);
  assert.equal(ruleSpecificityScore({ target_type: "location" }), 3);
  assert.equal(ruleSpecificityScore({ target_type: "zone" }), 2);
  assert.equal(ruleSpecificityScore({ target_type: null }), 1);

  const globalWarning = {
    id: 1,
    target_type: null,
    severity: "warning",
  };
  const zoneCritical = {
    id: 2,
    target_type: "zone",
    target_id: 1,
    severity: "critical",
  };
  const locationWarning = {
    id: 3,
    target_type: "location",
    target_id: 100,
    severity: "warning",
  };
  const zoneB = {
    id: 4,
    target_type: "zone",
    target_id: 2,
    severity: "critical",
  };

  const pickedA = pickMostSpecificRule(
    [globalWarning, zoneCritical, locationWarning, zoneB],
    scopeA,
  );
  assert.equal(pickedA?.id, 3, "location 應優於 zone／全域");

  const pickedB = pickMostSpecificRule(
    [globalWarning, zoneCritical, locationWarning, zoneB],
    scopeB,
  );
  assert.equal(pickedB?.id, 4, "B 區只應命中 zone B 或全域；此處 zone B 較具體");

  const onlyZoneA = filterAndSortRulesForScope(
    [zoneCritical, zoneB],
    scopeB,
  );
  assert.deepEqual(
    onlyZoneA.map((r) => r.id),
    [4],
  );

  assert.ok(compareRulesBySpecificity(locationWarning, zoneCritical) < 0);
  assert.ok(compareRulesBySpecificity(zoneCritical, globalWarning) < 0);

  const noScope = pickMostSpecificRule([zoneCritical, globalWarning], []);
  assert.equal(noScope?.id, 1, "無綁定範圍時僅全域規則適用");

  console.log("alertRuleScope.test.js: ok");
};

run();
