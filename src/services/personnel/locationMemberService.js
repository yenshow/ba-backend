/**
 * 地點可進出人員名單（person_location_access）SSOT
 */
const db = require("../../database/db");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const { formatMissingPersonIdLabels } = require("../../utils/personDisplayUtils");
const {
  isFaceRecognitionCameraMode,
} = require("../peopleCounting/peopleCountingConfig");
const logger = require("../../utils/logger").createLogger("LocationMemberService");

function parseSystemConfig(raw) {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return raw || {};
}

/** 701 地點：名單／權限可管，但不走 ISAPI 設備推送 */
function isPeopleCountingSoyalRosterConfig(cfg) {
  if (String(cfg.data_source || cfg.dataSource || "").trim() !== "soyal") {
    return false;
  }
  const entry = Number(cfg.entry_soyal_device_id ?? cfg.entrySoyalDeviceId);
  const exit = Number(cfg.exit_soyal_device_id ?? cfg.exitSoyalDeviceId);
  return (
    (Number.isFinite(entry) && entry > 0) || (Number.isFinite(exit) && exit > 0)
  );
}

/** 可 ISAPI／門禁機推送同步的人流設定（不含 soyal） */
function isPeopleCountingDevicePushConfig(cfg) {
  const entryIds = Array.isArray(cfg.entry_device_ids) ? cfg.entry_device_ids : [];
  if (entryIds.length > 0) return true;
  if (String(cfg.data_source || "").trim() !== "isapi_camera") return false;
  if (!isFaceRecognitionCameraMode(cfg.camera_mode)) return false;
  const {
    resolvePeopleCountingCameraDevices,
  } = require("../peopleCounting/peopleCountingConfig");
  return resolvePeopleCountingCameraDevices(cfg).cameraDeviceIds.length > 0;
}

/** 人流地點可管名單／entitlement（含 701 soyal） */
function isPeopleCountingSyncableConfig(cfg) {
  return (
    isPeopleCountingDevicePushConfig(cfg) || isPeopleCountingSoyalRosterConfig(cfg)
  );
}

function isRollCallSyncableConfig(cfg) {
  const deviceIds = Array.isArray(cfg.device_ids) ? cfg.device_ids : [];
  return deviceIds.some((id) => {
    const n = Number(id);
    return Number.isFinite(n) && n > 0;
  });
}

async function getLocationSystemSyncFlags(locationId) {
  const rows = await db.query(
    `
      SELECT system_type, system_config
      FROM active_location_systems
      WHERE location_id = ?
    `,
    [locationId],
  );
  let peopleCounting = false;
  let peopleCountingDevicePush = false;
  let rollCall = false;
  let vehiclePlates = false;
  for (const row of rows || []) {
    const cfg = parseSystemConfig(row.system_config);
    if (row.system_type === "people_counting") {
      if (isPeopleCountingSoyalRosterConfig(cfg)) peopleCounting = true;
      if (isPeopleCountingDevicePushConfig(cfg)) {
        peopleCounting = true;
        peopleCountingDevicePush = true;
      }
    }
    if (row.system_type === "roll_call") {
      if (isRollCallSyncableConfig(cfg)) rollCall = true;
    }
    if (row.system_type === "vehicle_access" && cfg.data_source === "isapi_camera") {
      const entryCam = Array.isArray(cfg.entry_camera_device_ids)
        ? cfg.entry_camera_device_ids
        : [];
      const exitCam = Array.isArray(cfg.exit_camera_device_ids)
        ? cfg.exit_camera_device_ids
        : [];
      if (entryCam.length > 0 || exitCam.length > 0) vehiclePlates = true;
    }
  }
  return { peopleCounting, peopleCountingDevicePush, rollCall, vehiclePlates };
}

/** 地點名單編輯：僅該地點實際具備的系統所對應之子權限 */
function resolveMemberEditPermissionCodes(flags) {
  const codes = [];
  if (flags?.peopleCounting) codes.push("system.people_counting.sync.edit");
  if (flags?.rollCall) codes.push("system.roll_call.sync.edit");
  if (flags?.vehiclePlates) codes.push("system.vehicle_access.plate.manage");
  return codes;
}

/** 門禁設備同步：僅人流／時段簽到地點 */
function resolveDeviceSyncPermissionCodes(flags) {
  const codes = [];
  if (flags?.peopleCounting) codes.push("system.people_counting.device_sync");
  if (flags?.rollCall) codes.push("system.roll_call.device_sync");
  return codes;
}

/**
 * 共用 personnel 端點粗閘門後，依地點 system_type 再核對子權限（admin 略過）
 * @param {"members"|"device_sync"} kind
 * @param {{ role?: string, permissions?: string[] }} user
 */
async function assertLocationScopedAccessPermission(locationId, kind, user) {
  if (user?.role === "admin") return;
  const flags = await getLocationSystemSyncFlags(locationId);
  const allowed =
    kind === "device_sync"
      ? resolveDeviceSyncPermissionCodes(flags)
      : resolveMemberEditPermissionCodes(flags);
  const held = Array.isArray(user?.permissions) ? user.permissions : [];
  if (allowed.length === 0 || !allowed.some((code) => held.includes(code))) {
    throwApiError(C.PERMISSION_DENIED, "權限不足");
  }
}

async function ensureLocationExists(locationId) {
  const id = Number.parseInt(String(locationId), 10);
  if (!Number.isFinite(id)) {
    throwApiError(C.PERSONNEL_VALIDATION_FAILED, "無效的地點 ID");
  }
  const rows = await db.query(`SELECT id FROM active_locations WHERE id = ? LIMIT 1`, [id]);
  if (!rows?.[0]) {
    throwApiError(C.PERSONNEL_VALIDATION_FAILED, "地點不存在");
  }
  return id;
}

/** 地點名單管理：人流門禁或 ISAPI 車輛地點 */
async function ensureLocationAllowsAccessMembers(locationId) {
  const id = await ensureLocationExists(locationId);
  const rows = await db.query(
    `
      SELECT ls.system_type, ls.system_config
      FROM active_location_systems ls
      WHERE ls.location_id = ?
    `,
    [id],
  );
  let allowed = false;
  for (const row of rows || []) {
    const cfg =
      typeof row.system_config === "string"
        ? (() => {
            try {
              return JSON.parse(row.system_config);
            } catch {
              return {};
            }
          })()
        : row.system_config || {};
    if (row.system_type === "people_counting") {
      if (isPeopleCountingSyncableConfig(cfg)) allowed = true;
    }
    if (row.system_type === "roll_call") {
      if (isRollCallSyncableConfig(cfg)) allowed = true;
    }
    if (row.system_type === "vehicle_access" && cfg.data_source === "isapi_camera") {
      const entryCam = Array.isArray(cfg.entry_camera_device_ids)
        ? cfg.entry_camera_device_ids
        : [];
      const exitCam = Array.isArray(cfg.exit_camera_device_ids)
        ? cfg.exit_camera_device_ids
        : [];
      if (entryCam.length > 0 || exitCam.length > 0) allowed = true;
    }
  }
  if (!allowed) {
    throwApiError(
      C.PERSONNEL_VALIDATION_FAILED,
      "此地點不支援名單管理（需設定人流門禁／701／時段簽到門禁機、人流攝影機或 ISAPI 車輛攝影機）",
    );
  }
  return id;
}

function clampInt(value, { min, max, fallback }) {
  const n = Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function syncLicensePlatesForLocation(locationId) {
  const id = await ensureLocationAllowsAccessMembers(locationId);
  const vehiclePlateSyncService = require("../vehicleAccess/vehiclePlateSyncService");
  return vehiclePlateSyncService.syncPlatesForLocation(id);
}

/** 套用名單後背景同步（不阻擋名單寫入） */
function triggerVehiclePlateSyncForLocation(locationId) {
  void syncLicensePlatesForLocation(locationId).catch((err) => {
    logger.error("車牌背景同步失敗", {
      locationId,
      message: err?.message || String(err),
    });
  });
}

async function triggerPeopleCountingSyncForLocation(locationId) {
  try {
    const personSyncJobService = require("./personSyncJobService");
    return await personSyncJobService.startSyncLocationJob(locationId);
  } catch (err) {
    logger.error("人流門禁背景同步啟動失敗", {
      locationId,
      message: err?.message || String(err),
    });
    return null;
  }
}

async function triggerDeviceSyncAfterMemberApply(locationId) {
  const flags = await getLocationSystemSyncFlags(locationId);
  const meta = {};

  // soyal 僅名單＋CSV 匯出，不啟動 ISAPI sync job
  if (flags.peopleCountingDevicePush || flags.rollCall) {
    const started = await triggerPeopleCountingSyncForLocation(locationId);
    if (started?.jobId) {
      meta.deviceSync = { triggered: true, jobId: started.jobId };
    }
  }

  if (flags.vehiclePlates) {
    triggerVehiclePlateSyncForLocation(locationId);
    meta.plateSync = { triggered: true };
  }

  return meta;
}

async function getPersonIdsByLocationId(locationId) {
  const rows = await db.query(
    "SELECT person_id FROM person_location_access WHERE location_id = ?",
    [locationId],
  );
  return (rows || []).map((r) => r.person_id);
}

async function getPersonsByLocationIdPaged(locationId, options = {}) {
  const id = await ensureLocationAllowsAccessMembers(locationId);
  const limit = clampInt(options.limit, { min: 1, max: 500, fallback: 20 });
  const offset = clampInt(options.offset, {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    fallback: 0,
  });
  const status = options.status ? String(options.status).trim() : "";
  const q = options.q != null ? String(options.q).trim() : "";

  const whereParts = ["pla.location_id = ?"];
  const params = [id];
  if (status) {
    params.push(status);
    whereParts.push("p.status = ?");
  }
  if (q) {
    params.push(`%${q}%`);
    params.push(`%${q}%`);
    whereParts.push("(p.employee_no ILIKE ? OR p.full_name ILIKE ?)");
  }

  const whereSql = `WHERE ${whereParts.join(" AND ")}`;

  const countRows = await db.query(
    `
      SELECT COUNT(*)::int AS total
      FROM person_location_access pla
      INNER JOIN active_persons p ON pla.person_id = p.id
      ${whereSql}
    `,
    params,
  );
  const total = countRows?.[0]?.total ?? 0;

  const rows = await db.query(
    `
      SELECT p.*, pg.name AS group_name
      FROM person_location_access pla
      INNER JOIN active_persons p ON pla.person_id = p.id
      LEFT JOIN active_person_groups pg ON p.person_group_id = pg.id
      ${whereSql}
      ORDER BY p.employee_no ASC
      LIMIT ? OFFSET ?
    `,
    [...params, limit, offset],
  );

  return { items: rows || [], total, limit, offset };
}

/**
 * 人員中心增量加入／移除地點名單（不蓋掉同地點其他人）
 * @returns {Promise<{ granted: number[], revoked: number[], locationIdsTouched: number[] }>}
 */
async function patchPersonLocationAccess(personId, { grantLocationIds = [], revokeLocationIds = [] } = {}) {
  const pid = Number(personId);
  if (!Number.isFinite(pid) || pid <= 0) {
    throwApiError(C.PERSONNEL_VALIDATION_FAILED, "無效的人員 ID");
  }
  const personRows = await db.query(
    `SELECT id, status FROM active_persons WHERE id = ? LIMIT 1`,
    [pid],
  );
  if (!personRows?.[0]) {
    throwApiError(C.PERSONNEL_VALIDATION_FAILED, "人員不存在");
  }

  const toPositiveIds = (list) =>
    [
      ...new Set(
        (Array.isArray(list) ? list : [])
          .map((x) => Number.parseInt(String(x), 10))
          .filter((n) => Number.isFinite(n) && n > 0)
          .map((n) => Math.trunc(n)),
      ),
    ];

  const grantIds = toPositiveIds(grantLocationIds);
  const revokeIds = toPositiveIds(revokeLocationIds);
  const overlap = grantIds.filter((id) => revokeIds.includes(id));
  if (overlap.length) {
    throwApiError(
      C.PERSONNEL_VALIDATION_FAILED,
      `同一地點不可同時加入與移除：${overlap.join(", ")}`,
    );
  }

  for (const locationId of [...grantIds, ...revokeIds]) {
    await ensureLocationAllowsAccessMembers(locationId);
  }

  const existingRows = await db.query(
    `SELECT location_id FROM person_location_access WHERE person_id = ?`,
    [pid],
  );
  const existing = new Set(
    (existingRows || [])
      .map((r) => Number(r.location_id))
      .filter((n) => Number.isFinite(n) && n > 0),
  );

  const granted = grantIds.filter((id) => !existing.has(id));
  const revoked = revokeIds.filter((id) => existing.has(id));

  if (granted.length || revoked.length) {
    await db.transaction(async (query) => {
      if (revoked.length) {
        await query(
          `DELETE FROM person_location_access
           WHERE person_id = ? AND location_id IN (${revoked.map(() => "?").join(",")})`,
          [pid, ...revoked],
        );
      }
      if (granted.length) {
        const valuesSql = granted.map(() => "(?, ?)").join(", ");
        const params = granted.flatMap((lid) => [pid, lid]);
        await query(
          `INSERT INTO person_location_access (person_id, location_id) VALUES ${valuesSql}
           ON CONFLICT (person_id, location_id) DO NOTHING`,
          params,
        );
      }
    });
  }

  for (const locationId of revoked) {
    try {
      const vehiclePlateSyncService = require("../vehicleAccess/vehiclePlateSyncService");
      await vehiclePlateSyncService.reconcileLocationMemberChange(locationId, [pid]);
    } catch {
      // 不阻擋授權寫入
    }
    try {
      const rollCallRows = await db.query(
        `SELECT 1 FROM active_location_systems
         WHERE location_id = ? AND system_type = 'roll_call'
         LIMIT 1`,
        [locationId],
      );
      if (rollCallRows?.length) {
        const {
          syncOpenSessionsAfterMemberChange,
        } = require("../rollCall/rollCallAssignmentService");
        await syncOpenSessionsAfterMemberChange(locationId);
      }
    } catch (err) {
      logger.warn("增量撤權後對齊時段簽到場次失敗", {
        locationId,
        personId: pid,
        message: err?.message || String(err),
      });
    }
  }

  return {
    granted,
    revoked,
    locationIdsTouched: [...new Set([...granted, ...revoked])],
  };
}

async function replaceLocationMembers(locationId, memberPersonIds = []) {
  const id = await ensureLocationAllowsAccessMembers(locationId);
  const previousIds = await getPersonIdsByLocationId(id);

  const rawIds = Array.isArray(memberPersonIds)
    ? memberPersonIds
        .map((x) => Number.parseInt(String(x), 10))
        .filter((x) => Number.isFinite(x))
    : [];
  const nextIds = Array.from(new Set(rawIds));

  if (nextIds.length > 0) {
    const rows = await db.query(
      `SELECT id FROM active_persons WHERE id IN (${nextIds.map(() => "?").join(",")})`,
      nextIds,
    );
    const existing = new Set((rows || []).map((r) => r.id));
    const missing = nextIds.filter((pid) => !existing.has(pid));
    if (missing.length > 0) {
      const labels = await formatMissingPersonIdLabels(missing);
      throwApiError(
        C.PERSONNEL_VALIDATION_FAILED,
        `人員不存在：${labels.join("、")}`,
      );
    }
  }

  await db.transaction(async (query) => {
    await query(
      "DELETE FROM person_location_access WHERE location_id = ? AND person_id IN (SELECT id FROM active_persons)",
      [id],
    );
    if (nextIds.length > 0) {
      const valuesSql = nextIds.map(() => "(?, ?)").join(", ");
      const params = nextIds.flatMap((pid) => [pid, id]);
      await query(
        `INSERT INTO person_location_access (person_id, location_id) VALUES ${valuesSql}`,
        params,
      );
    }
  });

  const removedPersonIds = (previousIds || []).filter((pid) => !nextIds.includes(pid));
  if (removedPersonIds.length > 0) {
    try {
      const vehiclePlateSyncService = require("../vehicleAccess/vehiclePlateSyncService");
      await vehiclePlateSyncService.reconcileLocationMemberChange(id, removedPersonIds);
    } catch {
      // 不阻擋名單寫入
    }
  }

  const syncMeta = await triggerDeviceSyncAfterMemberApply(id);

  // 時段簽到：門禁縮減後裁掉場次殘留（與排班儲存同一套 applyRosterPartition）
  try {
    const rollCallRows = await db.query(
      `SELECT 1 FROM active_location_systems
       WHERE location_id = ? AND system_type = 'roll_call'
       LIMIT 1`,
      [id],
    );
    if (rollCallRows?.length) {
      const {
        syncOpenSessionsAfterMemberChange,
      } = require("../rollCall/rollCallAssignmentService");
      await syncOpenSessionsAfterMemberChange(id);
    }
  } catch (err) {
    logger.warn("門禁名單變更後對齊時段簽到場次失敗", {
      locationId: id,
      message: err?.message || String(err),
    });
  }

  const paged = await getPersonsByLocationIdPaged(id, { limit: 20, offset: 0 });
  return { ...paged, ...syncMeta };
}

async function getLocationMemberIds(locationId) {
  const id = await ensureLocationAllowsAccessMembers(locationId);
  const ids = await getPersonIdsByLocationId(id);
  return Array.from(
    new Set(
      (ids || [])
        .map((x) => Number(x))
        .filter((n) => Number.isFinite(n) && n > 0)
        .map((n) => Math.trunc(n)),
    ),
  );
}

async function getPersonsWithAccessByLocationId(locationId) {
  const rows = await db.query(
    `SELECT p.id, p.employee_no, p.full_name, p.status, p.face_url, p.config,
            p.person_group_id, pg.name AS group_name
     FROM person_location_access pla
     INNER JOIN active_persons p ON pla.person_id = p.id
     LEFT JOIN active_person_groups pg ON p.person_group_id = pg.id
     WHERE pla.location_id = ? AND p.status = 'active'
     ORDER BY p.employee_no`,
    [locationId],
  );
  return rows || [];
}

async function listLicensePlatesByLocationId(locationId) {
  const id = await ensureLocationAllowsAccessMembers(locationId);
  const rows = await db.query(
    `
      SELECT
        plp.id,
        plp.person_id,
        plp.plate_number,
        plp.plate_normalized,
        plp.list_type,
        plp.effective_begin,
        plp.effective_end,
        plp.isapi_sync_status,
        plp.isapi_sync_error,
        plp.isapi_synced_at,
        p.employee_no,
        p.full_name,
        p.status AS person_status
      FROM person_license_plates plp
      INNER JOIN person_location_access pla ON pla.person_id = plp.person_id
      INNER JOIN active_persons p ON p.id = plp.person_id
      WHERE pla.location_id = ?
      ORDER BY p.employee_no ASC, plp.id ASC
    `,
    [id],
  );
  return rows || [];
}

/**
 * 人員狀態變更時的車牌設備 reconcile（對齊人流 inactive 語意）
 */
async function onPersonStatusChange(personId, prevStatus, nextStatus) {
  const pid = Number(personId);
  if (!Number.isFinite(pid)) return;
  const prev = String(prevStatus || "").trim();
  const next = String(nextStatus || "").trim();
  if (prev === next) return;

  const vehiclePlateSyncService = require("../vehicleAccess/vehiclePlateSyncService");

  if (prev === "active" && next === "inactive") {
    await vehiclePlateSyncService.purgePersonPlatesFromDevices(pid);
    return;
  }
  if (prev === "inactive" && next === "active") {
    await vehiclePlateSyncService.syncPersonPlates(pid);
  }
}

module.exports = {
  ensureLocationAllowsAccessMembers,
  getLocationSystemSyncFlags,
  isPeopleCountingSyncableConfig,
  isPeopleCountingDevicePushConfig,
  isPeopleCountingSoyalRosterConfig,
  isRollCallSyncableConfig,
  resolveMemberEditPermissionCodes,
  resolveDeviceSyncPermissionCodes,
  assertLocationScopedAccessPermission,
  getPersonIdsByLocationId,
  getPersonsByLocationIdPaged,
  replaceLocationMembers,
  patchPersonLocationAccess,
  getLocationMemberIds,
  getPersonsWithAccessByLocationId,
  listLicensePlatesByLocationId,
  onPersonStatusChange,
  syncLicensePlatesForLocation,
};
