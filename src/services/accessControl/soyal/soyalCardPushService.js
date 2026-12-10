/**
 * 701 一般卡直寫：地點名單 → TCP 2000（84H／87H／85H）
 */

const db = require("../../../database/db");
const C = require("../../../utils/apiErrorCodes");
const { throwApiError } = require("../../../utils/apiErrors");
const logger = require("../../../utils/logger").createLogger("soyalCardPush");
const personnelService = require("../../personnel/personnelService");
const syncState = require("../../personnel/personDeviceSyncStateService");
const { normalizePersistedStatus, API: SYNC_STATUS } = require("../../personnel/syncStatusCodes");
const {
  resolveAccessControlCards,
} = require("../../../utils/accessControlCardsUtils");
const { toApiSoyalBindings } = require("./soyalMappingUtils");
const {
  configFromDeviceRow,
  toLinkOptions,
} = require("./soyalConfigService");
const { invokeProtocolHex, sleep } = require("./tcpLinkClient");
const {
  listMappingsForDevice,
  deleteMapping,
} = require("./soyalPersonMappingService");
const {
  encodeUserRecord,
  encodeTagUid,
  decodeTagUid,
  buildWriteUserHex,
  buildReadUserHex,
  buildEraseUserHex,
  decodeUserEcho24,
  isEmptyUserEcho,
  expirePartsFromDate,
} = require("./protocol/eSeriesUserRecord");
const { NORMAL_ACCESS_CODE } = require("./soyalEventDecode");
const deviceService = require("../../devices/deviceService");
const operationalEventService = require("../../operationalEvents/operationalEventService");

const PUSH_GAP_MS = 80;
const USER_RECORD_BYTES = 24;
const USER_READ_BATCH = 8;

const loadSoyalLocationContext = async (locationId) => {
  const locId = Number(locationId);
  if (!Number.isFinite(locId) || locId <= 0) {
    throwApiError(C.VALIDATION_REQUIRED, "地點 ID 無效");
  }
  const systems = await db.query(
    `SELECT system_config FROM active_location_systems
     WHERE location_id = ? AND system_type = 'people_counting' LIMIT 1`,
    [locId],
  );
  const cfg = systems?.[0]?.system_config || {};
  const dataSource = String(cfg.data_source || cfg.dataSource || "").trim();
  if (dataSource !== "soyal") {
    throwApiError(C.BAD_REQUEST, "僅 dataSource=soyal 地點可直寫 701 一般卡");
  }
  const soyal = toApiSoyalBindings(cfg);
  const deviceId = soyal.entrySoyalDeviceId ?? soyal.exitSoyalDeviceId;
  if (!deviceId) {
    throwApiError(C.BAD_REQUEST, "地點尚未綁定 701 主機");
  }

  const endpoints = [
    {
      area: soyal.entrySoyalArea,
      node: soyal.entrySoyalNode,
      bank: soyal.entrySoyalIoBank,
    },
    {
      area: soyal.exitSoyalArea,
      node: soyal.exitSoyalNode,
      bank: soyal.exitSoyalIoBank,
    },
  ].filter((side) => side.node > 0);
  const [controller] = endpoints;
  if (!controller || endpoints.some(({ area, node }) =>
    area !== controller.area || node !== controller.node,
  )) {
    throwApiError(C.BAD_REQUEST, "701 卡片同步需要出入口使用同一控制器（Area／站號）");
  }

  // UserAddress 以主機為範圍。無法區分各地點持有的卡槽時，整份名單可能撤銷其他地點的卡片。
  const shared = await db.query(
    `SELECT 1 FROM active_location_systems
     WHERE location_id <> ? AND system_type = 'people_counting'
       AND system_config->>'data_source' = 'soyal'
       AND (system_config->>'entry_soyal_device_id' = ? OR system_config->>'exit_soyal_device_id' = ?)
     LIMIT 1`,
    [locId, String(deviceId), String(deviceId)],
  );
  if (shared.length > 0) {
    throwApiError(C.BAD_REQUEST, "701 主機與其他地點共用，無法安全同步整份卡片授權名單");
  }

  return {
    locationId: locId,
    deviceId: Number(deviceId),
    area: controller.area,
    node: controller.node,
    doorBanks: [...new Set(endpoints.map((side) => side.bank))],
  };
};

const resolvePersonAccess = (person) => {
  const personCfg =
    person.config && typeof person.config === "object" ? person.config : {};
  const ac =
    personCfg.access_control && typeof personCfg.access_control === "object"
      ? personCfg.access_control
      : person.access_control && typeof person.access_control === "object"
        ? person.access_control
        : {};
  const cards = resolveAccessControlCards(ac);
  const cardNo = cards[0]?.cardNo || "";
  const pin =
    ac.password != null
      ? String(ac.password).trim()
      : ac.pin != null
        ? String(ac.pin).trim()
        : "";
  const validity =
    ac.validity && typeof ac.validity === "object" ? ac.validity : {};
  const longTerm = validity.longTerm !== false && !validity.endTime;
  const expire = longTerm
    ? { expireYear: 0, expireMonth: 0, expireDay: 0 }
    : expirePartsFromDate(validity.endTime);
  return { cardNo, pin, expire };
};

async function buildSoyalSyncCandidates(persons, deviceId) {
  const noData = { status: SYNC_STATUS.NO_DATA, at: null };
  const states = await syncState.getStatesForDevice(
    deviceId, persons.map((person) => String(person.employee_no)),
  );
  return persons.map((person) => {
    const employeeNo = String(person.employee_no);
    const { cardNo } = resolvePersonAccess(person);
    const state = states.get(employeeNo);
    const status = normalizePersistedStatus(state?.card_status);
    const needsSync = Boolean(cardNo) && (
      status !== SYNC_STATUS.SUCCESS || state.card_hash !== syncState.hashCard({ cardNo })
    );
    return {
      employee_no: employeeNo,
      full_name: person.full_name || "",
      has_face: false,
      has_password: false,
      has_card: Boolean(cardNo),
      fingerprint_count: 0,
      needs_sync: needsSync,
      needs_sync_steps: needsSync ? ["card"] : [],
      last_sync: {
        user_info: noData,
        face: noData,
        fingerprint: noData,
        card: {
          status: cardNo ? status || SYNC_STATUS.PENDING : SYNC_STATUS.NO_DATA,
          at: cardNo ? state?.card_synced_at ?? null : null,
        },
      },
    };
  });
}

const loadLinkForDevice = async (deviceId) => {
  const { device: rawDevice } = await deviceService.getDeviceById(deviceId);
  if (!rawDevice) {
    throwApiError(C.BAD_REQUEST, "701 設備不存在");
  }
  if (rawDevice.enabled === false) {
    throwApiError(C.BAD_REQUEST, "701 設備已停用");
  }
  const linkCfg = configFromDeviceRow(rawDevice);
  if (!linkCfg?.host || !linkCfg?.loginUser) {
    throwApiError(C.BAD_REQUEST, "701 設備缺少 TCP-Link 主機或登入帳號");
  }
  return {
    link: toLinkOptions(linkCfg),
    deviceName: rawDevice.name || `設備 #${deviceId}`,
  };
};

const assertProtocolOk = (parsed, actionLabel) => {
  if (!parsed) {
    throw new Error(`${actionLabel}：無協定回應`);
  }
  if (parsed.kind === "nack") {
    throw new Error(`${actionLabel}：控制器 NACK`);
  }
  if (parsed.kind === "ack" || parsed.kind === "data") {
    return;
  }
  throw new Error(`${actionLabel}：無法確認控制器已執行指令`);
};

const readUsers = async (link, { area, node, userAddress, count }) => {
  const hex = buildReadUserHex(userAddress, count);
  const result = await invokeProtocolHex(
    link,
    { area, node, hex },
    [3, 4],
  );
  const parsed = result.parsed;
  if (parsed?.kind === "nack") {
    throw new Error("讀卡 NACK");
  }
  if (parsed?.kind !== "data" || parsed.data?.length !== USER_RECORD_BYTES * count) {
    throw new Error("控制器未回傳完整卡槽資料");
  }
  return Array.from({ length: count }, (_, index) => {
    const offset = index * USER_RECORD_BYTES;
    return decodeUserEcho24(parsed.data.subarray(offset, offset + USER_RECORD_BYTES));
  });
};

const readUser = async (link, options) => (await readUsers(link, { ...options, count: 1 }))[0];
const reverseAddressBytes = (address) => ((address & 0xff) << 8) | (address >>> 8);

async function checkMappedAddress(ctx, link, job, mappedAddresses) {
  const address = job.userAddress;
  const reversed = reverseAddressBytes(address);
  if (address === reversed || reversed === 0) return address;

  const current = await readUser(link, { ...ctx, userAddress: address });
  if (current.cardNo === job.uid) return address;

  // 舊版 84H 的位元組順序相反。比對讀回 UID 後，沿用設備上已有的卡槽。
  await sleep(PUSH_GAP_MS);
  const alternate = await readUser(link, { ...ctx, userAddress: reversed }).catch(() => null);
  if (alternate?.cardNo !== job.uid) return address;
  if (mappedAddresses.has(reversed)) {
    throw new Error("讀回相符的卡槽已配對其他人員，已略過寫入");
  }

  const changed = await db.query(
    `UPDATE soyal_person_mappings SET user_address = ?
     WHERE device_id = ? AND person_id = ? AND user_address = ?
     RETURNING user_address`,
    [reversed, ctx.deviceId, job.personId, address],
  );
  if (changed.length === 0) throw new Error("原有卡槽配對已變更，請重新套用權限");
  mappedAddresses.delete(address);
  mappedAddresses.add(reversed);
  return reversed;
}

async function findControllerAddresses(ctx, link, jobs, mappings) {
  const pending = new Set(jobs.map((job) => job.uid));
  const occupied = new Set(mappings.map((row) => Number(row.user_address)));
  const matched = new Map();
  const free = [];
  const hints = await db.query(
    `SELECT user_address FROM soyal_access_events
     WHERE device_id = ? AND area = ? AND node = ? AND log_code = ?
       AND user_address BETWEEN 1 AND 65535
     GROUP BY user_address ORDER BY max(event_time) DESC LIMIT 16`,
    [ctx.deviceId, ctx.area, ctx.node, NORMAL_ACCESS_CODE],
  );

  const isUsable = (address) =>
    (address < 9000 || address > 9999) && !occupied.has(address);
  const rememberMatch = (address, record) => {
    if (!isEmptyUserEcho(record) && pending.delete(record.cardNo)) {
      matched.set(record.cardNo, address);
      occupied.add(address);
    }
  };

  // 通行事件只提供候選槽位，讀回的 UID 必須與平台卡號相符。
  for (const hint of hints) {
    const address = Number(hint.user_address);
    if (pending.size === 0) break;
    if (!isUsable(address)) continue;
    const record = await readUser(link, { ...ctx, userAddress: address }).catch(() => null);
    if (record) rememberMatch(address, record);
    await sleep(PUSH_GAP_MS);
  }

  for (const [first, last] of [[1, 8999], [10000, 0xffff]]) {
    let address = first;
    while (free.length < pending.size && address <= last) {
      const count = Math.min(USER_READ_BATCH, last - address + 1);
      const records = await readUsers(link, { ...ctx, userAddress: address, count });
      for (const [index, record] of records.entries()) {
        const slot = address + index;
        if (!isUsable(slot)) continue;
        if (isEmptyUserEcho(record)) free.push(slot);
        else rememberMatch(slot, record);
      }
      address += count;
      await sleep(PUSH_GAP_MS);
    }
  }
  return { matched, free };
}

const writeUser = async (link, { area, node, record }) => {
  const hex = buildWriteUserHex(record, { withAntiPassback: false });
  const result = await invokeProtocolHex(link, { area, node, hex }, [3, 4]);
  assertProtocolOk(result.parsed, "寫卡");
  return result;
};

const eraseUser = async (link, { area, node, userAddress }) => {
  const hex = buildEraseUserHex(userAddress);
  const result = await invokeProtocolHex(link, { area, node, hex }, [3, 4]);
  assertProtocolOk(result.parsed, "撤銷卡");
};

async function revokeMappedCard(ctx, link, job, mappedAddresses) {
  const address = job.userAddress;
  let target = address;
  const current = await readUser(link, { ...ctx, userAddress: address });
  if (isEmptyUserEcho(current)) {
    const alternate = reverseAddressBytes(address);
    if (alternate === address) return;
    await sleep(PUSH_GAP_MS);
    const previous = await readUser(link, { ...ctx, userAddress: alternate });
    if (isEmptyUserEcho(previous)) return;

    const [person] = await db.query("SELECT config FROM persons WHERE id = ?", [job.personId]);
    const cardNo = person ? resolvePersonAccess(person).cardNo : "";
    if (!cardNo || mappedAddresses.has(alternate) ||
        decodeTagUid(encodeTagUid(cardNo)) !== previous.cardNo) {
      throw new Error("原配對槽為空，無法確認另一槽是否屬於此人員");
    }
    target = alternate;
  }

  await sleep(PUSH_GAP_MS);
  await eraseUser(link, { ...ctx, userAddress: target });
  await sleep(PUSH_GAP_MS);
  const verified = await readUser(link, { ...ctx, userAddress: target });
  if (!isEmptyUserEcho(verified)) throw new Error("控制器讀回的卡槽仍有授權資料");
}

/**
 * 推送單一地點一般卡至控制器
 * @returns {Promise<{ warnings: object[], pushed: number, erased: number, skipped: number }>}
 */
const pushEmployeeCardsForLocation = async (locationId, options = {}) => {
  const ctx = await loadSoyalLocationContext(locationId);
  const { link, deviceName } = await loadLinkForDevice(ctx.deviceId);
  const persons =
    await personnelService.getPersonsWithAccessByLocationId(ctx.locationId);
  const memberIds = new Set(
    (persons || []).map((p) => Number(p.id)).filter((n) => Number.isFinite(n)),
  );

  const warnings = [];
  let pushed = 0;
  let erased = 0;
  let skipped = 0;
  const actorUserId = options.actorUserId ?? null;
  const runQuery = (...args) => db.query(...args);
  const mappingsBefore = await listMappingsForDevice(runQuery, ctx.deviceId);
  const mappingByPerson = new Map();
  const mappedAddresses = new Set();
  for (const row of mappingsBefore) {
    const personId = Number(row.person_id);
    const address = Number(row.user_address);
    if (!mappingByPerson.has(personId)) mappingByPerson.set(personId, address);
    mappedAddresses.add(address);
  }

  const writeJobs = [];
  const revokeJobs = [];

  for (const person of persons || []) {
    const personId = Number(person.id);
    const { cardNo, pin, expire } = resolvePersonAccess(person);
    const employeeNo = String(person.employee_no ?? "").trim();
    const label = employeeNo || `person:${personId}`;
    const userAddress = mappingByPerson.get(personId);

    if (!cardNo) {
      skipped += 1;
      warnings.push({
        type: "skip_no_card",
        employeeNo: label,
        message: "無卡號，略過下發",
      });
      if (userAddress != null) {
        revokeJobs.push({ personId, employeeNo: label, userAddress, type: "erase_failed" });
      }
      continue;
    }

    try {
      const uid = decodeTagUid(encodeTagUid(cardNo));
      if (uid === "0") throw new Error("卡號無法轉成有效的 701 UID");
      writeJobs.push({ personId, employeeNo, label, cardNo, pin, expire, userAddress, uid });
    } catch (err) {
      warnings.push({ type: "write_failed", employeeNo: label, message: err.message });
      if (employeeNo) {
        await syncState.upsertStepState({
          deviceId: ctx.deviceId, employeeNo, step: "card", status: SYNC_STATUS.FAILED,
          hash: syncState.hashCard({ cardNo }), lastErrorMessage: err.message,
        });
      }
    }
  }

  const unassigned = writeJobs.filter((job) => job.userAddress == null);
  let addresses;
  let allocationError;
  if (unassigned.length > 0) {
    try {
      addresses = await findControllerAddresses(ctx, link, unassigned, mappingsBefore);
    } catch (error) {
      allocationError = error;
    }
  }

  for (const row of mappingsBefore) {
    const personId = Number(row.person_id);
    if (!memberIds.has(personId)) {
      revokeJobs.push({
        personId,
        employeeNo: row.employee_no ?? undefined,
        userAddress: Number(row.user_address),
        type: "revoke_failed",
      });
    }
  }

  for (const job of writeJobs) {
    const warningStart = warnings.length;
    try {
      if (job.userAddress == null) {
        if (allocationError) throw allocationError;
        let address = addresses.matched.get(job.uid);
        while (address == null && addresses.free.length > 0) {
          const free = addresses.free.shift();
          if (!mappedAddresses.has(free)) address = free;
        }
        if (address == null) throw new Error("找不到控制器可用的空卡槽");
        const rows = await db.query(
          `INSERT INTO soyal_person_mappings (device_id, user_address, person_id)
           VALUES (?, ?, ?) ON CONFLICT (device_id, user_address) DO NOTHING
           RETURNING user_address`,
          [ctx.deviceId, address, job.personId],
        );
        if (rows.length === 0) {
          throw new Error("卡槽已被其他同步工作使用，請重新套用權限");
        }
        job.userAddress = address;
        addresses.matched.delete(job.uid);
        mappedAddresses.add(address);
      } else {
        job.userAddress = await checkMappedAddress(ctx, link, job, mappedAddresses);
      }
      const record = encodeUserRecord({
        userAddress: job.userAddress,
        cardNo: job.cardNo,
        pin: job.pin,
        doorBanks: ctx.doorBanks,
        ...job.expire,
      });
      await writeUser(link, {
        area: ctx.area,
        node: ctx.node,
        record,
      });
      await sleep(PUSH_GAP_MS);
      let verified = null;
      try {
        verified = await readUser(link, {
          area: ctx.area,
          node: ctx.node,
          userAddress: job.userAddress,
        });
      } catch (err) {
        warnings.push({
          type: "verify_read_failed",
          employeeNo: job.label,
          userAddress: job.userAddress,
          message: err?.message || String(err),
        });
      }
      if (verified?.cardNo === job.uid) {
        pushed += 1;
      } else if (verified) {
        warnings.push({
          type: "verify_mismatch",
          employeeNo: job.label,
          userAddress: job.userAddress,
          message: "控制器讀回的卡號與平台卡號不符",
        });
      }
      await sleep(PUSH_GAP_MS);
    } catch (err) {
      warnings.push({
        type: "write_failed",
        employeeNo: job.label,
        userAddress: job.userAddress,
        message: err?.message || String(err),
      });
    }
    if (job.employeeNo) {
      const failure = warnings[warningStart];
      await syncState.upsertStepState({
        deviceId: ctx.deviceId,
        employeeNo: job.employeeNo,
        step: "card",
        status: failure ? SYNC_STATUS.FAILED : SYNC_STATUS.SUCCESS,
        hash: syncState.hashCard({ cardNo: job.cardNo }),
        lastErrorMessage: failure?.message ?? null,
      });
    }
  }

  for (const job of revokeJobs) {
    try {
      await revokeMappedCard(ctx, link, job, mappedAddresses);
      if (job.employeeNo) {
        await syncState.deleteSyncStates(ctx.deviceId, [job.employeeNo]);
      }
      await deleteMapping(runQuery, ctx.deviceId, job.userAddress);
      erased += 1;
      await sleep(PUSH_GAP_MS);
    } catch (err) {
      warnings.push({
        ...job,
        message: err?.message || String(err),
      });
    }
  }

  void operationalEventService.recordEvent({
    source: "people_counting",
    event_kind: "control_write",
    location_id: ctx.locationId,
    device_id: ctx.deviceId,
    bit_key: "soyal_card_push",
    new_value: warnings.length === 0,
    actor_user_id: actorUserId,
    message: `701 一般卡直寫 ${deviceName}：推送 ${pushed}、撤銷 ${erased}、略過 ${skipped}、警告 ${warnings.length}`,
    ref_table: "locations",
    ref_id: ctx.locationId,
    payload: {
      pushed,
      erased,
      skipped,
      warningCount: warnings.length,
      // 不含 PIN／完整卡號清單
      area: ctx.area,
      node: ctx.node,
    },
  });

  logger.info("701 一般卡直寫完成", {
    locationId: ctx.locationId,
    deviceId: ctx.deviceId,
    pushed,
    erased,
    skipped,
    warnings: warnings.length,
  });

  return {
    deviceId: ctx.deviceId,
    area: ctx.area,
    node: ctx.node,
    pushed,
    erased,
    skipped,
    warnings: warnings.map((warning) => ({ deviceId: ctx.deviceId, deviceName, ...warning })),
  };
};

module.exports = {
  buildSoyalSyncCandidates,
  pushEmployeeCardsForLocation,
};
