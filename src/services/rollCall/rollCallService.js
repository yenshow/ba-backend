/**
 * 時段簽到：地點規則、當日場次快照、門禁人臉成功比對、結場。
 * 時區 Asia/Taipei。可跨日（結束早於開始）。通知不在本模組。
 */
const db = require("../../database/db");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const logger = require("../../utils/logger").createLogger("rollCall");
const {
  extractSubEventType,
  extractAccessEventIdentity,
  shouldDisplayAccessEventPicture,
} = require("../peopleCounting/accessControlLogLabels");
const {
  UNGROUPED_GROUP_ID,
  UNGROUPED_GROUP_NAME,
  groupPersonsByPersonGroup,
} = require("../../utils/personGroupUtils");
const operationalEventService = require("../operationalEvents/operationalEventService");
const {
  summaryRollCall,
} = require("../operationalEvents/operationalEventCopy");
const {
  loadPlaceContextByLocationId,
} = require("../operationalEvents/operationalEventPlaceContext");
const { normalizeRollCallStatLabels } = require("../entryExit/statLabels");
const {
  taipeiParts,
  timeToMinutes,
  minutesToTime,
  formatPgDate,
  formatTime,
  addDaysYmd,
  resolveActiveWindow,
  pickPrimarySession,
} = require("./rollCallWindow");

let reconcileChain = Promise.resolve();

const enqueueReconcile = (fn) => {
  const run = reconcileChain.then(fn, fn);
  reconcileChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
};

const normalizeMediaPath = (raw) => {
  const value = raw != null ? String(raw).trim() : "";
  if (value === "") return undefined;
  return value.startsWith("/") ? value : `/${value}`;
};

const normalizeIds = (list) => [
  ...new Set(
    (Array.isArray(list) ? list : [])
      .map((value) => Number(value))
      .filter((n) => Number.isFinite(n) && n > 0)
      .map((n) => Math.trunc(n)),
  ),
];

const parseSystemConfig = (config) => {
  if (typeof config === "string") {
    try {
      return JSON.parse(config) || {};
    } catch {
      return {};
    }
  }
  return config && typeof config === "object" ? config : {};
};

const parseDeviceIds = (config) => {
  const raw = parseSystemConfig(config);
  return normalizeIds(raw.device_ids);
};

const mapRule = (row) => ({
  id: Number(row.id),
  locationId: Number(row.location_id),
  name: row.name,
  windowStart: formatTime(row.window_start),
  windowEnd: formatTime(row.window_end),
  enabled: row.enabled !== false,
});

const assertLocationIsRollCall = async (locationId) => {
  const rows = await db.query(
    `SELECT ls.system_config
     FROM active_location_systems ls
     WHERE ls.location_id = ? AND ls.system_type = 'roll_call'
     LIMIT 1`,
    [locationId],
  );
  if (!rows?.length) {
    throwApiError(C.NOT_FOUND, "找不到時段簽到地點");
  }
  return parseDeviceIds(rows[0].system_config);
};

const parseRuleInput = (body) => {
  const name = String(body?.name ?? "").trim();
  if (!name) throwApiError(C.VALIDATION_REQUIRED, "規則名稱不能為空");
  if (name.length > 100) {
    throwApiError(C.VALIDATION_REQUIRED, "規則名稱長度不能超過 100 字元");
  }
  const locationId = Number(body?.locationId ?? body?.location_id);
  if (!Number.isFinite(locationId) || locationId <= 0) {
    throwApiError(C.VALIDATION_REQUIRED, "地點不能為空");
  }
  const startMin = timeToMinutes(body?.windowStart ?? body?.window_start);
  const endMin = timeToMinutes(body?.windowEnd ?? body?.window_end);
  if (startMin == null || endMin == null) {
    throwApiError(C.VALIDATION_REQUIRED, "時段格式須為 HH:mm");
  }
  if (endMin === startMin) {
    throwApiError(C.VALIDATION_REQUIRED, "結束時間不可等於開始時間");
  }
  const enabled = body?.enabled !== false;
  const ruleIdRaw = body?.id;
  const ruleId =
    ruleIdRaw != null &&
    Number.isFinite(Number(ruleIdRaw)) &&
    Number(ruleIdRaw) > 0
      ? Math.trunc(Number(ruleIdRaw))
      : null;
  return {
    id: ruleId,
    name,
    locationId: Math.trunc(locationId),
    startMin,
    endMin,
    enabled,
  };
};

const loadLocationMembers = async (locationId) => {
  const {
    getPersonsWithAccessByLocationId,
  } = require("../personnel/locationMemberService");
  return getPersonsWithAccessByLocationId(locationId);
};

const getRuleById = async (ruleId) => {
  const rows = await db.query(
    `SELECT * FROM active_roll_call_rules WHERE id = ? LIMIT 1`,
    [ruleId],
  );
  if (!rows?.length) throwApiError(C.NOT_FOUND, "找不到規則");
  return mapRule(rows[0]);
};

const listRules = async (locationId) => {
  const params = [];
  let sql = `SELECT * FROM active_roll_call_rules`;
  if (locationId) {
    params.push(locationId);
    sql += ` WHERE location_id = ?`;
  }
  // 依建立順序（id）；編輯端新增規則應接在末尾，勿依 window_start 重排
  sql += ` ORDER BY location_id, id`;
  const rows = await db.query(sql, params);
  return (rows || []).map((row) => mapRule(row));
};

const insertRuleRow = async (locationId, input) => {
  const rows = await db.query(
    `INSERT INTO roll_call_rules
      (location_id, name, window_start, window_end, enabled)
     VALUES (?, ?, ?::time, ?::time, ?)
     RETURNING id`,
    [
      locationId,
      input.name,
      minutesToTime(input.startMin),
      minutesToTime(input.endMin),
      input.enabled,
    ],
  );
  return Number(rows[0].id);
};

const updateRuleRow = async (ruleId, input) => {
  await db.query(
    `UPDATE active_roll_call_rules
     SET name = ?, window_start = ?::time, window_end = ?::time,
         enabled = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [
      input.name,
      minutesToTime(input.startMin),
      minutesToTime(input.endMin),
      input.enabled,
      ruleId,
    ],
  );
};

const createRule = async (body) => {
  const input = parseRuleInput(body);
  await assertLocationIsRollCall(input.locationId);
  const ruleId = await insertRuleRow(input.locationId, input);
  return getRuleById(ruleId);
};

const updateRule = async (ruleId, body) => {
  const existing = await getRuleById(ruleId);
  const input = parseRuleInput({
    ...existing,
    locationId: existing.locationId,
    ...body,
    locationId: existing.locationId,
  });
  await updateRuleRow(ruleId, input);
  return getRuleById(ruleId);
};

/** advisory lock 命名空間（與 locationId 組成雙 int key） */
const ROLL_CALL_RULES_LOCK_NS = 85201401;

const emptyRulesWriteSideEffects = () => ({
  clearedFutureAssignmentCount: 0,
  closedOpenSessionCount: 0,
});

/**
 * 封存規則後：清未來排班、結清 open 場次（歷史 attendance 保留）。
 * @param {Function} tx
 * @param {number[]} ruleIds
 */
const applyArchivedRulesSideEffectsInTx = async (tx, ruleIds) => {
  const ids = normalizeIds(ruleIds);
  if (ids.length === 0) return emptyRulesWriteSideEffects();

  const today = taipeiParts().date;
  const cleared = await tx(
    `DELETE FROM roll_call_assignments
     WHERE rule_id = ANY(?::int[]) AND assignment_date >= ?::date
     RETURNING id`,
    [ids, today],
  );

  const openSessions = await tx(
    `SELECT id FROM roll_call_sessions
     WHERE rule_id = ANY(?::int[]) AND status = 'open'`,
    [ids],
  );
  const sessionIds = (openSessions || [])
    .map((row) => Number(row.id))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (sessionIds.length) {
    await tx(
      `UPDATE roll_call_sessions
       SET status = 'closed', closed_at = CURRENT_TIMESTAMP
       WHERE id = ANY(?::int[]) AND status = 'open'`,
      [sessionIds],
    );
    await tx(
      `UPDATE included_roll_call_attendance
       SET status = 'absent'
       WHERE session_id = ANY(?::int[]) AND status = 'pending'`,
      [sessionIds],
    );
  }

  return {
    clearedFutureAssignmentCount: (cleared || []).length,
    closedOpenSessionCount: sessionIds.length,
  };
};

const assertLocationIsRollCallInTx = async (tx, locationId) => {
  const rows = await tx(
    `SELECT ls.id
     FROM active_location_systems ls
     WHERE ls.location_id = ? AND ls.system_type = 'roll_call'
     LIMIT 1`,
    [locationId],
  );
  if (!rows?.length) {
    throwApiError(C.NOT_FOUND, "找不到時段簽到地點");
  }
};

const listRulesInTx = async (tx, locationId) => {
  const rows = await tx(
    `SELECT * FROM active_roll_call_rules
     WHERE location_id = ?
     ORDER BY id`,
    [locationId],
  );
  return (rows || []).map((row) => mapRule(row));
};

/**
 * 以完整清單取代某地點規則（可掛入既有 DB transaction）。
 * body.rules: Array<{ id?, name, windowStart, windowEnd, enabled }>
 */
const replaceLocationRulesInTx = async (tx, locationId, rulesInput) => {
  const id = Number(locationId);
  if (!Number.isFinite(id) || id <= 0) {
    throwApiError(C.VALIDATION_REQUIRED, "地點不能為空");
  }
  const list = Array.isArray(rulesInput) ? rulesInput : [];
  if (list.length === 0) {
    throwApiError(C.VALIDATION_REQUIRED, "至少需要一筆時段規則");
  }
  const parsed = list.map((item) =>
    parseRuleInput({ ...item, locationId: id }),
  );

  await tx(`SELECT pg_advisory_xact_lock(?, ?)`, [ROLL_CALL_RULES_LOCK_NS, id]);
  await assertLocationIsRollCallInTx(tx, id);

  const existing = await tx(
    `SELECT id FROM active_roll_call_rules WHERE location_id = ? FOR UPDATE`,
    [id],
  );
  const existingIds = new Set(
    (existing || [])
      .map((row) => Number(row.id))
      .filter((n) => Number.isFinite(n)),
  );
  const keepIds = new Set();

  try {
    for (const input of parsed) {
      let ruleId = input.id && existingIds.has(input.id) ? input.id : null;
      if (ruleId) {
        await tx(
          `UPDATE active_roll_call_rules
           SET name = ?, window_start = ?::time, window_end = ?::time,
               enabled = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND location_id = ?`,
          [
            input.name,
            minutesToTime(input.startMin),
            minutesToTime(input.endMin),
            input.enabled,
            input.id,
            id,
          ],
        );
      } else {
        const rows = await tx(
          `INSERT INTO roll_call_rules
            (location_id, name, window_start, window_end, enabled)
           VALUES (?, ?, ?::time, ?::time, ?)
           RETURNING id`,
          [
            id,
            input.name,
            minutesToTime(input.startMin),
            minutesToTime(input.endMin),
            input.enabled,
          ],
        );
        ruleId = Number(rows[0].id);
      }
      keepIds.add(ruleId);
    }

    const toDelete = [...existingIds].filter((ruleId) => !keepIds.has(ruleId));
    let sideEffects = emptyRulesWriteSideEffects();
    if (toDelete.length) {
      await tx(
        `UPDATE roll_call_rules
         SET archived_at = CURRENT_TIMESTAMP, enabled = FALSE
         WHERE id = ANY(?::int[]) AND archived_at IS NULL`,
        [toDelete],
      );
      sideEffects = await applyArchivedRulesSideEffectsInTx(tx, toDelete);
    }

    const rules = await listRulesInTx(tx, id);
    return {
      rules,
      ...sideEffects,
    };
  } catch (err) {
    if (err?.code === "23505") {
      throwApiError(
        C.ROLL_CALL_RULES_WRITE_CONFLICT,
        "時段規則寫入衝突，請稍後再儲存一次",
      );
    }
    throw err;
  }
};

const deleteRule = async (ruleId) => {
  const id = Number(ruleId);
  if (!Number.isFinite(id) || id <= 0) {
    throwApiError(C.NOT_FOUND, "找不到規則");
  }

  return db.transaction(async (tx) => {
    const existing = await tx(
      `SELECT id, location_id FROM active_roll_call_rules WHERE id = ? FOR UPDATE`,
      [id],
    );
    if (!existing?.length) throwApiError(C.NOT_FOUND, "找不到規則");
    const locationId = Number(existing[0].location_id);
    await tx(`SELECT pg_advisory_xact_lock(?, ?)`, [
      ROLL_CALL_RULES_LOCK_NS,
      locationId,
    ]);
    await tx(
      `UPDATE roll_call_rules
       SET archived_at = CURRENT_TIMESTAMP, enabled = FALSE
       WHERE id = ? AND archived_at IS NULL`,
      [id],
    );
    const sideEffects = await applyArchivedRulesSideEffectsInTx(tx, [id]);
    return { id, ...sideEffects };
  });
};

const replaceLocationRules = async (locationId, rulesInput) => {
  const id = Number(locationId);
  if (!Number.isFinite(id) || id <= 0) {
    throwApiError(C.VALIDATION_REQUIRED, "地點不能為空");
  }
  await assertLocationIsRollCall(id);
  // 並發以 replaceLocationRulesInTx 內 advisory lock／FOR UPDATE 為準
  return db.transaction(async (tx) =>
    replaceLocationRulesInTx(tx, id, rulesInput),
  );
};

/**
 * 開場／補插名單（與排班儲存後對齊共用 applyRosterPartitionToSession）。
 * 未啟用排班日：全門禁 → pending。
 * 已啟用排班日：本場規則 → pending；當日完全無指派 → leave。
 */
const snapshotAttendance = async (sessionId, locationId, ruleId, sessionDate) => {
  const members = await loadLocationMembers(locationId);
  const {
    resolveRosterPartition,
    applyRosterPartitionToSession,
  } = require("./rollCallAssignmentService");
  const partition = await resolveRosterPartition(
    locationId,
    ruleId,
    sessionDate,
    members,
  );
  await applyRosterPartitionToSession(sessionId, partition);
};

/** 簽到地點 → 營運事件地點／system_id */
const loadRollCallOeContext = async (locationId) => {
  const place = await loadPlaceContextByLocationId(locationId);
  const id = place.locationId;
  if (!id) return { ...place, systemId: null };
  const rows = await db.query(
    `SELECT id FROM active_location_systems
     WHERE location_id = ? AND system_type = 'roll_call'
     LIMIT 1`,
    [id],
  );
  const systemId = Number(rows?.[0]?.id);
  return {
    ...place,
    systemId: Number.isFinite(systemId) && systemId > 0 ? systemId : null,
  };
};

const recordRollCallOperationalEvent = (input = {}) => {
  void operationalEventService.recordEvent({
    source: "roll_call",
    event_kind: "access",
    created_at: input.created_at,
    location_id: input.locationId ?? null,
    system_id: input.systemId ?? null,
    device_id: input.deviceId ?? null,
    message: summaryRollCall({
      action: input.action,
      placeLabel: input.placeLabel ?? null,
      detail: input.detail ?? null,
      ruleName: input.ruleName ?? null,
    }),
    actor_user_id: input.actorUserId ?? null,
    ref_table: input.refTable ?? null,
    ref_id: input.refId ?? null,
    payload: {
      accessKind: "roll_call",
      rollCallAction: input.rollCallAction,
      ...(input.payloadExtra && typeof input.payloadExtra === "object"
        ? input.payloadExtra
        : {}),
    },
  });
};

/** 人臉成功可否將出勤列改為 present（leave／已 present 不可） */
const canFacePromoteAttendanceStatus = (status) => {
  const s = status != null ? String(status) : "";
  return s !== "present" && s !== "leave";
};

const applyFaceMatches = async (
  sessionId,
  deviceIds,
  startIso,
  endIso,
  statsResetAt = null,
  oeCtx = null,
) => {
  if (!deviceIds.length) return;
  let effectiveStart = startIso;
  if (statsResetAt) {
    const resetMs = new Date(statsResetAt).getTime();
    const startMs = Date.parse(startIso);
    if (
      Number.isFinite(resetMs) &&
      Number.isFinite(startMs) &&
      resetMs > startMs
    ) {
      effectiveStart = new Date(statsResetAt).toISOString();
    }
  }
  const events = await db.query(
    `SELECT id, device_id, event_time, payload
     FROM isapi_access_events
     WHERE device_id = ANY(?::int[])
       AND event_time >= ?
       AND event_time < ?
     ORDER BY event_time ASC`,
    [deviceIds, effectiveStart, endIso],
  );
  const attendance = await db.query(
    `SELECT id, employee_no, full_name, status, source
     FROM included_roll_call_attendance
     WHERE session_id = ?`,
    [sessionId],
  );
  const byNo = new Map();
  for (const row of attendance || []) {
    const no = row.employee_no != null ? String(row.employee_no).trim() : "";
    if (no && !byNo.has(no)) byNo.set(no, row);
  }
  for (const event of events || []) {
    const payload =
      event.payload && typeof event.payload === "object" ? event.payload : {};
    if (extractSubEventType(payload) !== 75) continue;
    const identity = extractAccessEventIdentity(payload);
    const employeeNo = identity.employeeNo;
    if (!employeeNo) continue;
    const row = byNo.get(employeeNo);
    if (!row || !canFacePromoteAttendanceStatus(row.status)) continue;
    const updated = await db.query(
      `UPDATE included_roll_call_attendance
       SET status = 'present', source = 'face', checked_in_at = ?, event_id = ?
       WHERE id = ?
         AND status IN ('pending', 'absent')
       RETURNING id`,
      [event.event_time, event.id, row.id],
    );
    if (updated?.length) {
      row.status = "present";
      row.source = "face";
      if (oeCtx) {
        const personName =
          (row.full_name != null && String(row.full_name).trim()) ||
          identity.personName ||
          null;
        const who = personName || employeeNo;
        const deviceId =
          event.device_id != null && Number.isFinite(Number(event.device_id))
            ? Number(event.device_id)
            : null;
        recordRollCallOperationalEvent({
          created_at:
            event.event_time != null
              ? new Date(event.event_time).toISOString()
              : undefined,
          locationId: oeCtx.locationId,
          systemId: oeCtx.systemId,
          deviceId,
          placeLabel: oeCtx.placeLabel,
          ruleName: oeCtx.ruleName,
          action: "人臉簽到",
          detail: who,
          rollCallAction: "check_in",
          refTable: "roll_call_attendance",
          refId: Number(updated[0].id),
          payloadExtra: {
            sessionId,
            ruleId: oeCtx.ruleId ?? null,
            accessEventId: Number(event.id),
            personName,
            employeeNo,
            verifyMethod: "face",
            result: "pass",
          },
        });
      }
    }
  }
};

const closeSession = async (sessionId, oeCtx = null) => {
  const pendingRows = await db.query(
    `SELECT COUNT(*)::int AS n
     FROM included_roll_call_attendance
     WHERE session_id = ? AND status = 'pending'`,
    [sessionId],
  );
  const absentCount = Number(pendingRows?.[0]?.n) || 0;
  const closed = await db.query(
    `UPDATE roll_call_sessions
     SET status = 'closed', closed_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'open'
     RETURNING id`,
    [sessionId],
  );
  await db.query(
    `UPDATE included_roll_call_attendance
     SET status = 'absent'
     WHERE session_id = ? AND status = 'pending'`,
    [sessionId],
  );
  // 僅首次結場寫入（避免排程重跑重複投影）
  if (oeCtx && closed?.length) {
    recordRollCallOperationalEvent({
      locationId: oeCtx.locationId,
      systemId: oeCtx.systemId,
      placeLabel: oeCtx.placeLabel,
      ruleName: oeCtx.ruleName,
      action: "場次結場",
      detail: absentCount > 0 ? `未到 ${absentCount} 人` : "應到皆已簽到",
      rollCallAction: "session_close",
      refTable: "roll_call_sessions",
      refId: sessionId,
      payloadExtra: {
        sessionId,
        ruleId: oeCtx.ruleId ?? null,
        absentCount,
        result: "closed",
      },
    });
  }
};

const ensureSession = async (rule, dateStr) => {
  const inserted = await db.query(
    `INSERT INTO roll_call_sessions (rule_id, session_date, status)
     VALUES (?, ?::date, 'open')
     ON CONFLICT (rule_id, session_date) DO NOTHING
     RETURNING id`,
    [rule.id, dateStr],
  );
  if (inserted?.length) {
    await snapshotAttendance(
      Number(inserted[0].id),
      Number(rule.location_id ?? rule.locationId),
      Number(rule.id),
      dateStr,
    );
    return Number(inserted[0].id);
  }
  const existing = await db.query(
    `SELECT id FROM roll_call_sessions WHERE rule_id = ? AND session_date = ?::date LIMIT 1`,
    [rule.id, dateStr],
  );
  return existing?.[0]?.id != null ? Number(existing[0].id) : null;
};

const reconcileRule = async (rule, deviceIds, now = new Date()) => {
  const window = resolveActiveWindow(rule, now);
  if (!window) return;
  const sessionId = await ensureSession(rule, window.sessionDate);
  if (!sessionId) return;
  const locationId = Number(rule.location_id ?? rule.locationId);
  await snapshotAttendance(
    sessionId,
    locationId,
    Number(rule.id),
    window.sessionDate,
  );
  const sessionMeta = await db.query(
    `SELECT stats_reset_at FROM roll_call_sessions WHERE id = ? LIMIT 1`,
    [sessionId],
  );
  const oePlace = await loadRollCallOeContext(locationId);
  const oeCtx = {
    locationId: oePlace.locationId,
    systemId: oePlace.systemId,
    placeLabel: oePlace.placeLabel,
    ruleId: rule.id != null ? Number(rule.id) : null,
    ruleName: rule.name != null ? String(rule.name).trim() : null,
  };
  await applyFaceMatches(
    sessionId,
    deviceIds,
    window.startIso,
    window.endIso,
    sessionMeta?.[0]?.stats_reset_at || null,
    oeCtx,
  );
  if (Date.now() >= Date.parse(window.endIso)) {
    await closeSession(sessionId, oeCtx);
  }
};

const loadEnabledRules = async () => {
  const rows = await db.query(
    `SELECT r.*, ls.system_config
     FROM active_roll_call_rules r
     INNER JOIN active_location_systems ls
       ON ls.location_id = r.location_id AND ls.system_type = 'roll_call'
     WHERE r.enabled = TRUE`,
    [],
  );
  return rows || [];
};

const reconcileToday = async () => {
  const rules = await loadEnabledRules();
  for (const rule of rules) {
    try {
      await reconcileRule(rule, parseDeviceIds(rule.system_config));
    } catch (error) {
      logger.warn("時段簽到補跑失敗", {
        ruleId: rule.id,
        error: error?.message || String(error),
      });
    }
  }
};

const reconcileTodayQueued = () => enqueueReconcile(() => reconcileToday());

const countBySession = async (sessionIds) => {
  const map = new Map();
  if (!sessionIds.length) return map;
  const rows = await db.query(
    `SELECT session_id,
            COUNT(*) FILTER (WHERE status <> 'leave')::int AS expected,
            COUNT(*) FILTER (WHERE status = 'present')::int AS present
     FROM included_roll_call_attendance
     WHERE session_id = ANY(?::int[])
     GROUP BY session_id`,
    [sessionIds],
  );
  for (const row of rows || []) {
    const expected = Number(row.expected) || 0;
    const present = Number(row.present) || 0;
    map.set(Number(row.session_id), {
      expectedCount: expected,
      presentCount: present,
      absentCount: Math.max(0, expected - present),
    });
  }
  return map;
};

/** 場次應到 → 單位格（群組即時 JOIN persons，對齊人流） */
const unitsBySession = async (sessionIds) => {
  const map = new Map();
  if (!sessionIds.length) return map;
  const rows = await db.query(
    `SELECT a.session_id,
            COALESCE(p.person_group_id, 0)::int AS group_id,
            COALESCE(NULLIF(BTRIM(MAX(pg.name)), ''), ?) AS group_name,
            COUNT(*) FILTER (WHERE a.status <> 'leave')::int AS expected,
            COUNT(*) FILTER (WHERE a.status = 'present')::int AS present
     FROM included_roll_call_attendance a
     INNER JOIN persons p ON p.id = a.person_id
     LEFT JOIN person_groups pg ON pg.id = p.person_group_id
     WHERE a.session_id = ANY(?::int[])
     GROUP BY a.session_id, COALESCE(p.person_group_id, 0)`,
    [UNGROUPED_GROUP_NAME, sessionIds],
  );
  for (const row of rows || []) {
    const sid = Number(row.session_id);
    const groupId = Number(row.group_id) || UNGROUPED_GROUP_ID;
    const list = map.get(sid) || [];
    list.push({
      id: groupId,
      name:
        groupId === UNGROUPED_GROUP_ID
          ? UNGROUPED_GROUP_NAME
          : row.group_name && String(row.group_name).trim()
            ? String(row.group_name).trim()
            : UNGROUPED_GROUP_NAME,
      currentCount: Number(row.present) || 0,
      totalCount: Number(row.expected) || 0,
    });
    map.set(sid, list);
  }
  for (const [sid, list] of map.entries()) {
    list.sort((a, b) => {
      if (a.id === UNGROUPED_GROUP_ID) return 1;
      if (b.id === UNGROUPED_GROUP_ID) return -1;
      return String(a.name).localeCompare(String(b.name), "zh-Hant");
    });
    map.set(sid, list);
  }
  return map;
};

/** 有工號才計入預覽應到 */
const personHasEmployeeNo = (person) => {
  const employeeNo =
    person?.employee_no != null ? String(person.employee_no).trim() : "";
  return Boolean(employeeNo);
};

/** 地點應到名單 → 單位格（時段尚未開始預覽；僅 working，不含休） */
const buildRosterUnits = (members) =>
  groupPersonsByPersonGroup(members).map((group) => ({
    id: group.id,
    name: group.name,
    currentCount: 0,
    totalCount: group.list.filter(personHasEmployeeNo).length,
  }));

const countRosterExpected = (members) => {
  let n = 0;
  for (const person of members || []) {
    if (personHasEmployeeNo(person)) n += 1;
  }
  return n;
};

const getToday = async () => {
  await reconcileTodayQueued();
  const parts = taipeiParts();
  const locations = await db.query(
    `SELECT l.id, l.name, z.name AS zone_name, ls.system_config
     FROM locations l
     LEFT JOIN zones z ON z.id = l.zone_id
     INNER JOIN active_location_systems ls
       ON ls.location_id = l.id AND ls.system_type = 'roll_call'
     ORDER BY z.sort_order NULLS LAST, z.name, l.sort_order NULLS LAST, l.name`,
    [],
  );
  const rules = await listRules();
  const yesterday = addDaysYmd(parts.date, -1);
  const sessions = await db.query(
    `SELECT s.*, r.name AS rule_name, r.location_id,
            r.window_start, r.window_end
     FROM roll_call_sessions s
     INNER JOIN active_roll_call_rules r ON r.id = s.rule_id
     WHERE s.session_date IN (?::date, ?::date)`,
    [parts.date, yesterday],
  );
  const sessionIds = (sessions || []).map((row) => Number(row.id));
  const counts = await countBySession(sessionIds);
  const unitsMap = await unitsBySession(sessionIds);
  const sessionByKey = new Map(
    (sessions || []).map((row) => [
      `${Number(row.rule_id)}:${formatPgDate(row.session_date)}`,
      row,
    ]),
  );

  const {
    resolveExpectedMembers,
  } = require("./rollCallAssignmentService");

  const locationPayloads = [];
  for (const location of locations || []) {
    const locationId = Number(location.id);
    const members = await loadLocationMembers(locationId);
    const locationRules = rules.filter(
      (rule) => rule.locationId === locationId,
    );
    const expectedCache = new Map();
    const loadPreviewMembers = async (ruleId, sessionDate) => {
      const key = `${ruleId}:${sessionDate}`;
      if (expectedCache.has(key)) return expectedCache.get(key);
      const previewMembers = await resolveExpectedMembers(
        locationId,
        ruleId,
        sessionDate,
        members,
      );
      expectedCache.set(key, previewMembers);
      return previewMembers;
    };
    const buildSummary = async (rule, sessionDate) => {
      const session = sessionByKey.get(`${rule.id}:${sessionDate}`);
      const tally = session ? counts.get(Number(session.id)) : null;
      const hasSession = Boolean(session);
      let expectedCount = tally?.expectedCount ?? 0;
      if (!hasSession) {
        const previewMembers = await loadPreviewMembers(rule.id, sessionDate);
        expectedCount = countRosterExpected(previewMembers);
      }
      return {
        id: hasSession ? Number(session.id) : null,
        ruleId: rule.id,
        ruleName: rule.name,
        windowStart: rule.windowStart,
        windowEnd: rule.windowEnd,
        status: hasSession ? session.status : "not_started",
        sessionDate,
        expectedCount,
        presentCount: hasSession ? (tally?.presentCount ?? 0) : 0,
        absentCount: hasSession
          ? (tally?.absentCount ?? 0)
          : expectedCount,
      };
    };
    const sessionSummaries = [];
    const seen = new Set();
    for (const rule of locationRules) {
      if (!rule.enabled) continue;
      const key = `${rule.id}:${parts.date}`;
      sessionSummaries.push(await buildSummary(rule, parts.date));
      seen.add(key);
      const active = resolveActiveWindow(rule);
      if (active && !seen.has(`${rule.id}:${active.sessionDate}`)) {
        sessionSummaries.push(
          await buildSummary(rule, active.sessionDate),
        );
        seen.add(`${rule.id}:${active.sessionDate}`);
      }
    }
    const primary = pickPrimarySession(sessionSummaries);
    let units = [];
    if (primary?.id != null) {
      units = unitsMap.get(primary.id) || [];
    } else if (primary) {
      const previewMembers = await loadPreviewMembers(
        primary.ruleId,
        primary.sessionDate,
      );
      units = buildRosterUnits(previewMembers);
    } else {
      units = buildRosterUnits(members);
    }
    const cfg = parseSystemConfig(location.system_config);
    locationPayloads.push({
      locationId,
      name: location.name,
      zoneName: location.zone_name,
      deviceIds: normalizeIds(cfg.device_ids),
      statLabels: normalizeRollCallStatLabels(cfg.stat_labels),
      sessions: sessionSummaries,
      /** 對齊人流 units：id／name／currentCount／totalCount */
      units,
    });
  }

  return {
    date: parts.date,
    locations: locationPayloads,
  };
};

const resetLocationToday = async (locationId, options = {}) => {
  const id = Number(locationId);
  if (!Number.isFinite(id) || id <= 0) {
    throwApiError(C.VALIDATION_REQUIRED, "地點無效");
  }
  await assertLocationIsRollCall(id);
  await reconcileTodayQueued();
  const parts = taipeiParts();
  const yesterday = addDaysYmd(parts.date, -1);
  const sessionRows = await db.query(
    `SELECT s.id, s.session_date, r.id AS rule_id, r.name,
            r.window_start, r.window_end, r.location_id
     FROM roll_call_sessions s
     INNER JOIN active_roll_call_rules r ON r.id = s.rule_id
     WHERE r.location_id = ? AND s.session_date IN (?::date, ?::date)`,
    [id, parts.date, yesterday],
  );
  const sessions = [];
  for (const row of sessionRows || []) {
    const sessionDate = formatPgDate(row.session_date);
    if (sessionDate === parts.date) {
      sessions.push(row);
      continue;
    }
    const active = resolveActiveWindow({
      enabled: true,
      window_start: row.window_start,
      window_end: row.window_end,
    });
    if (active && active.sessionDate === sessionDate) sessions.push(row);
  }
  const resetAt = new Date();
  for (const row of sessions) {
    const sessionId = Number(row.id);
    await db.query(
      `UPDATE included_roll_call_attendance
       SET status = 'pending', source = NULL, checked_in_at = NULL, event_id = NULL
       WHERE session_id = ? AND status <> 'leave'`,
      [sessionId],
    );
    await db.query(
      `UPDATE roll_call_sessions
       SET status = 'open', closed_at = NULL, stats_reset_at = ?
       WHERE id = ?`,
      [resetAt, sessionId],
    );
    await snapshotAttendance(
      sessionId,
      id,
      Number(row.rule_id),
      sessionDate,
    );
  }
  const resetSessionCount = sessions.length;
  const oePlace = await loadRollCallOeContext(id);
  const actorUserId =
    options.actorUserId != null && Number.isFinite(Number(options.actorUserId))
      ? Number(options.actorUserId)
      : null;
  recordRollCallOperationalEvent({
    created_at: resetAt.toISOString(),
    locationId: oePlace.locationId,
    systemId: oePlace.systemId,
    placeLabel: oePlace.placeLabel,
    action: "重置統計",
    detail: resetSessionCount > 0 ? `${resetSessionCount} 場次` : "無今日場次",
    rollCallAction: "stats_reset",
    actorUserId,
    refTable: "locations",
    refId: id,
    payloadExtra: {
      resetSessionCount,
      statsResetAt: resetAt.toISOString(),
      result: "reset",
    },
  });
  const rules = await db.query(
    `SELECT r.*, ls.system_config
     FROM active_roll_call_rules r
     INNER JOIN active_location_systems ls
       ON ls.location_id = r.location_id AND ls.system_type = 'roll_call'
     WHERE r.location_id = ? AND r.enabled = TRUE`,
    [id],
  );
  for (const rule of rules || []) {
    try {
      await reconcileRule(rule, parseDeviceIds(rule.system_config));
    } catch (error) {
      logger.warn("時段簽到重置後補跑失敗", {
        ruleId: rule.id,
        error: error?.message || String(error),
      });
    }
  }
  return {
    resetSessionCount,
    statsResetAt: resetAt.toISOString(),
  };
};

const getSession = async (sessionId, options = {}) => {
  if (options.reconcile !== false) {
    await reconcileTodayQueued();
  }
  const rows = await db.query(
    `SELECT s.*, r.name AS rule_name, r.location_id,
            r.window_start, r.window_end,
            l.name AS location_name, z.name AS zone_name
     FROM roll_call_sessions s
     INNER JOIN roll_call_rules r ON r.id = s.rule_id
     LEFT JOIN locations l ON l.id = r.location_id
     INNER JOIN zones z ON z.id = l.zone_id
     WHERE s.id = ?
     LIMIT 1`,
    [sessionId],
  );
  if (!rows?.length) throwApiError(C.NOT_FOUND, "找不到場次");
  const session = rows[0];
  const counts = await countBySession([Number(session.id)]);
  const tally = counts.get(Number(session.id)) || {
    expectedCount: 0,
    presentCount: 0,
    absentCount: 0,
  };
  const attendance = await db.query(
    `SELECT a.person_id, a.employee_no, a.full_name,
            p.person_group_id, pg.name AS group_name, p.face_url,
            a.status, a.source, a.checked_in_at,
            e.picture_path AS event_picture_path, e.payload AS event_payload
     FROM included_roll_call_attendance a
     INNER JOIN persons p ON p.id = a.person_id
     LEFT JOIN person_groups pg ON pg.id = p.person_group_id
     LEFT JOIN isapi_access_events e ON e.id = a.event_id
     WHERE a.session_id = ?
     ORDER BY
       CASE WHEN p.person_group_id IS NULL THEN 1 ELSE 0 END,
       pg.name NULLS LAST,
       a.employee_no`,
    [sessionId],
  );
  const sessionDate = formatPgDate(session.session_date);
  return {
    id: Number(session.id),
    ruleId: Number(session.rule_id),
    ruleName: session.rule_name,
    locationId: Number(session.location_id),
    locationName: session.location_name,
    zoneName: session.zone_name,
    sessionDate,
    windowStart: formatTime(session.window_start),
    windowEnd: formatTime(session.window_end),
    status: session.status,
    ...tally,
    attendance: (attendance || []).map((row) => {
      const groupId =
        row.person_group_id != null &&
        Number.isFinite(Number(row.person_group_id))
          ? Number(row.person_group_id)
          : UNGROUPED_GROUP_ID;
      const photoUrl = normalizeMediaPath(row.face_url);
      const eventPayload =
        row.event_payload && typeof row.event_payload === "object"
          ? row.event_payload
          : {};
      const eventPhotoUrl = shouldDisplayAccessEventPicture(
        eventPayload,
        row.event_picture_path,
      )
        ? normalizeMediaPath(row.event_picture_path)
        : undefined;
      return {
        personId: Number(row.person_id),
        employeeNo: row.employee_no,
        fullName: row.full_name || "",
        groupId,
        groupName:
          groupId === UNGROUPED_GROUP_ID
            ? UNGROUPED_GROUP_NAME
            : row.group_name || UNGROUPED_GROUP_NAME,
        status: row.status,
        source: row.source,
        checkedInAt: row.checked_in_at,
        /** 與人流單位人員名單 photoUrl 同語意（persons.face_url） */
        photoUrl,
        /** 簽到當次門禁事件抓拍（isapi_access_events.picture_path） */
        eventPhotoUrl,
      };
    }),
  };
};

const getHistory = async ({
  limit = 50,
  offset = 0,
  startDate,
  endDate,
  locationId,
} = {}) => {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const parts = taipeiParts();
  const start =
    startDate != null && String(startDate).trim() !== ""
      ? formatPgDate(startDate)
      : parts.date;
  const end =
    endDate != null && String(endDate).trim() !== ""
      ? formatPgDate(endDate)
      : parts.date;
  const locId =
    locationId != null &&
    Number.isFinite(Number(locationId)) &&
    Number(locationId) > 0
      ? Math.trunc(Number(locationId))
      : null;

  const params = [start, end];
  let where = `s.session_date >= ?::date AND s.session_date <= ?::date`;
  if (locId != null) {
    where += ` AND r.location_id = ?`;
    params.push(locId);
  }

  const countRows = await db.query(
    `SELECT COUNT(*)::int AS cnt
     FROM roll_call_sessions s
     INNER JOIN roll_call_rules r ON r.id = s.rule_id
     WHERE ${where}`,
    params,
  );
  const rows = await db.query(
    `SELECT s.id, s.session_date, s.status, r.name AS rule_name, r.location_id,
            l.name AS location_name, z.name AS zone_name
     FROM roll_call_sessions s
     INNER JOIN roll_call_rules r ON r.id = s.rule_id
     INNER JOIN locations l ON l.id = r.location_id
     INNER JOIN zones z ON z.id = l.zone_id
     WHERE ${where}
     ORDER BY s.session_date DESC, s.id DESC
     LIMIT ? OFFSET ?`,
    [...params, safeLimit, safeOffset],
  );
  const counts = await countBySession(
    (rows || []).map((row) => Number(row.id)),
  );
  return {
    total: Number(countRows?.[0]?.cnt) || 0,
    limit: safeLimit,
    offset: safeOffset,
    startDate: start,
    endDate: end,
    sessions: (rows || []).map((row) => ({
      id: Number(row.id),
      sessionDate: formatPgDate(row.session_date),
      status: row.status,
      ruleName: row.rule_name,
      locationId: Number(row.location_id),
      locationName: row.location_name,
      zoneName: row.zone_name,
      ...(counts.get(Number(row.id)) || {
        expectedCount: 0,
        presentCount: 0,
        absentCount: 0,
      }),
    })),
  };
};

/** 完整報表：區間內場次摘要＋名單列（對齊人流 Simulation 資料形狀） */
const getReport = async ({ startDate, endDate, locationId } = {}) => {
  const history = await getHistory({
    limit: 200,
    offset: 0,
    startDate,
    endDate,
    locationId,
  });
  const sessions = history.sessions || [];
  const sessionIds = sessions.map((s) => s.id);
  if (sessionIds.length === 0) {
    return {
      startDate: history.startDate,
      endDate: history.endDate,
      sessions: [],
      attendance: [],
    };
  }

  const sessionMeta = new Map(sessions.map((s) => [s.id, s]));
  const attendanceRows = await db.query(
    `SELECT a.session_id, a.person_id, a.employee_no, a.full_name,
            p.person_group_id, pg.name AS group_name, p.face_url,
            a.status, a.source, a.checked_in_at,
            e.picture_path AS event_picture_path, e.payload AS event_payload
     FROM included_roll_call_attendance a
     INNER JOIN persons p ON p.id = a.person_id
     LEFT JOIN person_groups pg ON pg.id = p.person_group_id
     LEFT JOIN isapi_access_events e ON e.id = a.event_id
     WHERE a.session_id = ANY(?::int[])
     ORDER BY a.session_id, a.employee_no`,
    [sessionIds],
  );

  const attendance = (attendanceRows || []).map((row) => {
    const sessionId = Number(row.session_id);
    const meta = sessionMeta.get(sessionId);
    const groupId =
      row.person_group_id != null &&
      Number.isFinite(Number(row.person_group_id))
        ? Number(row.person_group_id)
        : UNGROUPED_GROUP_ID;
    const photoUrl = normalizeMediaPath(row.face_url);
    const eventPayload =
      row.event_payload && typeof row.event_payload === "object"
        ? row.event_payload
        : {};
    const eventPhotoUrl = shouldDisplayAccessEventPicture(
      eventPayload,
      row.event_picture_path,
    )
      ? normalizeMediaPath(row.event_picture_path)
      : undefined;
    return {
      sessionId,
      sessionDate: meta?.sessionDate || "",
      locationId: meta?.locationId ?? 0,
      zoneName: meta?.zoneName || "",
      locationName: meta?.locationName || "",
      ruleName: meta?.ruleName || "",
      personId: Number(row.person_id),
      employeeNo: row.employee_no || "",
      fullName: row.full_name || "",
      groupId,
      groupName:
        groupId === UNGROUPED_GROUP_ID
          ? UNGROUPED_GROUP_NAME
          : row.group_name || UNGROUPED_GROUP_NAME,
      status: row.status,
      source: row.source,
      checkedInAt: row.checked_in_at,
      photoUrl,
      eventPhotoUrl,
    };
  });

  return {
    startDate: history.startDate,
    endDate: history.endDate,
    sessions,
    attendance,
  };
};

const setAttendanceLeave = async (
  sessionId,
  personId,
  onLeave,
  options = {},
) => {
  const sid = Number(sessionId);
  const pid = Number(personId);
  if (!Number.isFinite(sid) || sid <= 0 || !Number.isFinite(pid) || pid <= 0) {
    throwApiError(C.VALIDATION_REQUIRED, "場次或人員無效");
  }
  const sessions = await db.query(
    `SELECT s.id, s.status, r.location_id, r.name AS rule_name, r.id AS rule_id
     FROM roll_call_sessions s
     INNER JOIN active_roll_call_rules r ON r.id = s.rule_id
     WHERE s.id = ?
     LIMIT 1`,
    [sid],
  );
  if (!sessions?.length) throwApiError(C.NOT_FOUND, "找不到場次");
  const session = sessions[0];
  const rows = await db.query(
    `SELECT id, status, full_name, employee_no
     FROM included_roll_call_attendance
     WHERE session_id = ? AND person_id = ?
     LIMIT 1`,
    [sid, pid],
  );
  if (!rows?.length) throwApiError(C.NOT_FOUND, "找不到簽到人員");
  const row = rows[0];
  const wantLeave = onLeave !== false && onLeave !== "false";
  if (wantLeave) {
    if (row.status !== "leave") {
      await db.query(
        `UPDATE included_roll_call_attendance
         SET status = 'leave', source = 'manual', checked_in_at = NULL, event_id = NULL
         WHERE id = ?`,
        [row.id],
      );
    }
  } else if (row.status === "leave") {
    const nextStatus = session.status === "closed" ? "absent" : "pending";
    await db.query(
      `UPDATE included_roll_call_attendance
       SET status = ?, source = NULL, checked_in_at = NULL, event_id = NULL
       WHERE id = ?`,
      [nextStatus, row.id],
    );
  }
  const oePlace = await loadRollCallOeContext(Number(session.location_id));
  const who =
    (row.full_name != null && String(row.full_name).trim()) || row.employee_no;
  const actorUserId =
    options.actorUserId != null && Number.isFinite(Number(options.actorUserId))
      ? Number(options.actorUserId)
      : null;
  recordRollCallOperationalEvent({
    locationId: oePlace.locationId,
    systemId: oePlace.systemId,
    placeLabel: oePlace.placeLabel,
    ruleName: session.rule_name,
    action: wantLeave ? "排休" : "取消休假",
    detail: who,
    rollCallAction: wantLeave ? "leave_set" : "leave_clear",
    actorUserId,
    refTable: "roll_call_attendance",
    refId: Number(row.id),
    payloadExtra: {
      sessionId: sid,
      ruleId: Number(session.rule_id),
      personId: pid,
      employeeNo: row.employee_no,
      result: wantLeave ? "leave" : "cleared",
    },
  });
  return getSession(sid, { reconcile: false });
};

/**
 * 尚未開場時預覽應到名單（門禁 ∩ 排班；狀態一律 pending／leave）。
 */
const getExpectedRosterPreview = async (locationId, ruleId, sessionDate) => {
  const id = Number(locationId);
  const rid = Number(ruleId);
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(rid) || rid <= 0) {
    throwApiError(C.VALIDATION_REQUIRED, "地點或規則無效");
  }
  const dateStr = formatPgDate(sessionDate);
  if (!dateStr) throwApiError(C.VALIDATION_REQUIRED, "日期無效");
  const {
    resolveRosterPartition,
  } = require("./rollCallAssignmentService");
  const members = await loadLocationMembers(id);
  const partition = await resolveRosterPartition(id, rid, dateStr, members);
  const mapRow = (person, status) => {
    const groupId =
      person.person_group_id != null &&
      Number.isFinite(Number(person.person_group_id))
        ? Number(person.person_group_id)
        : UNGROUPED_GROUP_ID;
    return {
      personId: Number(person.id),
      employeeNo: person.employee_no != null ? String(person.employee_no) : "",
      fullName: person.full_name || "",
      groupId,
      groupName:
        groupId === UNGROUPED_GROUP_ID
          ? UNGROUPED_GROUP_NAME
          : person.group_name || UNGROUPED_GROUP_NAME,
      status,
      source: null,
      checkedInAt: null,
      photoUrl: normalizeMediaPath(person.face_url),
    };
  };
  const attendance = [
    ...partition.working.filter(personHasEmployeeNo).map((p) => mapRow(p, "pending")),
    ...partition.dayOff.filter(personHasEmployeeNo).map((p) => mapRow(p, "leave")),
  ];
  return {
    locationId: id,
    ruleId: rid,
    sessionDate: dateStr,
    rosterActive: Boolean(partition.rosterActive),
    expectedCount: partition.working.filter(personHasEmployeeNo).length,
    attendance,
  };
};

module.exports = {
  listRules,
  createRule,
  updateRule,
  deleteRule,
  replaceLocationRules,
  replaceLocationRulesInTx,
  getToday,
  resetLocationToday,
  getSession,
  getExpectedRosterPreview,
  canFacePromoteAttendanceStatus,
  getHistory,
  getReport,
  setAttendanceLeave,
  reconcileTodayQueued,
};
