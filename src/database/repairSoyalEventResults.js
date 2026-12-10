const {
  INVALID_CARD_CODE,
  NORMAL_ACCESS_CODE,
  classifySoyalEvent,
} = require("../services/accessControl/soyal/soyalEventDecode");
const { resolveDoorEventDisplay } = require("../services/peopleCounting/accessControlLogLabels");

async function repairSoyalEventResults(pool) {
  const granted = classifySoyalEvent(NORMAL_ACCESS_CODE);
  const denied = classifySoyalEvent(INVALID_CARD_CODE);
  const unknown = classifySoyalEvent(null);

  // 修正與遷移標記在同一個 SQL statement，失敗時兩者一起回滾。
  await pool.query(
    `WITH pending AS (
       INSERT INTO ba_schema_migrations (name)
       VALUES ('soyal_event_results_v1')
       ON CONFLICT DO NOTHING
       RETURNING name
     ), expected AS (
       SELECT id, log_code,
              CASE log_code WHEN $1 THEN $3 WHEN $2 THEN $4 ELSE $5 END AS result,
              CASE WHEN log_code = $1 THEN direction END AS direction
       FROM soyal_access_events
       WHERE EXISTS (SELECT 1 FROM pending)
     ), corrected AS (
       UPDATE soyal_access_events AS e
       SET result = x.result,
           direction = x.direction,
           user_address = CASE WHEN x.log_code = $2 THEN 0 ELSE e.user_address END,
           person_id = CASE WHEN x.log_code = $2 THEN NULL ELSE e.person_id END,
           employee_no = CASE WHEN x.log_code = $2 THEN NULL ELSE e.employee_no END,
           payload = CASE WHEN x.log_code = $2 THEN
             e.payload || '{"userAddress":0,"employeeNoString":null,"personName":null}'::jsonb
             ELSE e.payload END
       FROM expected AS x
       WHERE e.id = x.id
         AND (e.result IS DISTINCT FROM x.result
           OR e.direction IS DISTINCT FROM x.direction
           OR (x.log_code = $2 AND (e.user_address IS DISTINCT FROM 0
             OR e.person_id IS NOT NULL OR e.employee_no IS NOT NULL
             OR e.payload->>'employeeNoString' IS NOT NULL OR e.payload->>'personName' IS NOT NULL)))
       RETURNING e.id, e.log_code, e.result, e.direction, e.user_address, e.employee_no, e.payload
     )
     UPDATE operational_events AS oe
     SET message = CASE e.log_code WHEN $1 THEN $6 WHEN $2 THEN $7 ELSE $8 END,
         payload = COALESCE(oe.payload, '{}'::jsonb) || jsonb_build_object(
           'result', e.result, 'direction', e.direction, 'userAddress', e.user_address,
           'employeeNo', e.employee_no, 'personName', e.payload->>'personName'
         )
     FROM corrected AS e
     WHERE oe.ref_table = 'soyal_access_events' AND oe.ref_id = e.id`,
    [
      NORMAL_ACCESS_CODE, INVALID_CARD_CODE,
      granted, denied, unknown,
      ...[granted, denied, unknown].map((result) => `701 ${resolveDoorEventDisplay(result).eventLabel}`),
    ],
  );
}

module.exports = repairSoyalEventResults;
