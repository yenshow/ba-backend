/**
 * 門禁 ISAPI（major=5）：依 subEventType／InfoList.minor 解析事件與驗證方式
 */

const EVENT_LABEL_BY_SUB = {
  2077: "酒精檢測正常",
  2078: "飲酒",
  2079: "醉酒",
};

const VERIFY_KEY_BY_SUB = {
  1: "card",
  9: "card",
  38: "fingerprint",
  39: "fingerprint",
  75: "face",
  76: "face",
};

const VERIFY_LABEL = { face: "人臉", card: "卡片", fingerprint: "指紋" };

const FAIL_SUBS = new Set([9, 39, 76]);

/** 設備 multipart「JSON 後接圖」僅人臉驗證事件帶抓拍；指紋／卡片等多為純 JSON */
const SUB_TYPES_WITH_SNAPSHOT = new Set([75, 76]);

function extractSubEventType(payload) {
  if (!payload || typeof payload !== "object") return null;
  const direct = payload.subEventType ?? payload.minor;
  if (direct != null && Number.isFinite(Number(direct))) return Number(direct);
  const list = payload.InfoList ?? payload.infoList;
  if (list == null) return null;
  const items = Array.isArray(list) ? list : [list];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const minor = item.minor ?? item.Minor;
    if (minor != null && Number.isFinite(Number(minor))) return Number(minor);
  }
  return null;
}

/**
 * 解析門禁事件方向／標籤（僅依 device_id ∈ entry／exit）。
 * @param {number|null} sub
 * @param {{ deviceId?: number|null, entryDeviceIds?: Set<number>, exitDeviceIds?: Set<number> }} [opts]
 */
function resolveAccessControlEvent(sub, opts = {}) {
  if (sub != null && EVENT_LABEL_BY_SUB[sub]) {
    return { eventType: "failed", eventLabel: EVENT_LABEL_BY_SUB[sub] };
  }
  if (sub != null && FAIL_SUBS.has(sub)) {
    return resolveDoorEventDisplay("failed");
  }

  const deviceId =
    opts.deviceId != null && Number.isFinite(Number(opts.deviceId))
      ? Number(opts.deviceId)
      : null;
  if (deviceId != null && deviceId > 0) {
    if (opts.entryDeviceIds instanceof Set && opts.entryDeviceIds.has(deviceId)) {
      return resolveDoorEventDisplay("success", "entry");
    }
    if (opts.exitDeviceIds instanceof Set && opts.exitDeviceIds.has(deviceId)) {
      return resolveDoorEventDisplay("success", "exit");
    }
  }
  // 無可靠歸屬時預設進場（與 transition 首筆 exit 忽略搭配）
  return resolveDoorEventDisplay("success", "entry");
}

function resolveVerifyMethodKey(payload) {
  const sub = extractSubEventType(payload);
  if (sub == null) return null;
  if (sub === 2077 || sub === 2078 || sub === 2079) return "alcohol";
  return VERIFY_KEY_BY_SUB[sub] || null;
}

function resolveVerifyMethodLabel(payload) {
  const key = resolveVerifyMethodKey(payload);
  if (!key || key === "alcohol") return key === "alcohol" ? "酒精" : null;
  return VERIFY_LABEL[key] || null;
}

/**
 * ISAPI AccessControllerEvent.mask：yes／no／unknown
 * @param {unknown} raw
 * @returns {"yes"|"no"|null}
 */
function normalizeMaskKey(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === "yes") return "yes";
  if (s === "no") return "no";
  return null;
}

const MASK_LABEL = { yes: "有", no: "無" };
const MASK_CODE = { yes: "Y", no: "N" };

/**
 * 平台 UI／logs／報表顯示用
 * @param {object|null|undefined} payload
 * @returns {"有"|"無"|null}
 */
function resolveMaskLabel(payload) {
  if (!payload || typeof payload !== "object") return null;
  const key = normalizeMaskKey(payload.mask);
  return key ? MASK_LABEL[key] : null;
}

/**
 * 外部整合（資料庫對接／記錄轉存）輸出用
 * @param {object|null|undefined} payload
 * @returns {"Y"|"N"|null}
 */
function resolveMaskCode(payload) {
  if (!payload || typeof payload !== "object") return null;
  const key = normalizeMaskKey(payload.mask);
  return key ? MASK_CODE[key] : null;
}

/** 能力集／事件假設：mg/100ml｜mg/L（實機訂閱鍵名待驗證） */
const ALCOHOL_UNIT_TYPES = new Set(["mg/100ml", "mg/L"]);

/**
 * ISAPI AccessControllerEvent.alcoholDetectionInfo.concentrationInfo
 * @param {object|null|undefined} payload
 * @returns {{ value: number, unit: string|null }|null}
 */
function resolveAlcoholConcentration(payload) {
  if (!payload || typeof payload !== "object") return null;
  const info = payload.alcoholDetectionInfo;
  if (!info || typeof info !== "object") return null;
  const conc = info.concentrationInfo;
  if (!conc || typeof conc !== "object") return null;
  if (conc.concentrationValue == null || conc.concentrationValue === "") return null;
  const n = Number(conc.concentrationValue);
  if (!Number.isFinite(n)) return null;
  const value = Math.min(440, Math.max(0, n));
  const unitRaw =
    conc.concentrationUnitType != null
      ? String(conc.concentrationUnitType).trim()
      : "";
  const unit = ALCOHOL_UNIT_TYPES.has(unitRaw) ? unitRaw : null;
  return { value, unit };
}

/**
 * @param {{ value: number, unit: string|null }|null|undefined} conc
 * @returns {string}
 */
function formatAlcoholConcentrationDisplay(conc) {
  if (!conc || conc.value == null || !Number.isFinite(Number(conc.value))) return "";
  const v = Number(conc.value);
  return conc.unit ? `${v} ${conc.unit}` : String(v);
}

function trimOrNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s || null;
}

/** 營運事件 payload.result：pass／fail */
function resolveOperationalAccessResult(payload) {
  const sub = extractSubEventType(payload);
  if (sub != null && FAIL_SUBS.has(sub)) return "fail";
  // 2078 飲酒、2079 醉酒；2077 酒精檢測正常仍為 pass
  if (sub === 2078 || sub === 2079) return "fail";
  return "pass";
}

/** 門禁 ISAPI payload 身分欄（message 與 payload 共用） */
function extractAccessEventIdentity(payload) {
  const ac = payload || {};
  return {
    personName: trimOrNull(ac.personName ?? ac.name),
    employeeNo: trimOrNull(ac.employeeNoString ?? ac.employeeNo),
    cardNo: trimOrNull(ac.cardNo),
  };
}

/**
 * 驗證失敗（卡片／指紋／人臉）且無工號／姓名 → 顯示「陌生」。
 * 不含酒精語意事件（2077–2079），避免覆寫「飲酒／醉酒」標籤。
 */
function resolveAccessStrangerDisplay({ sub, eventLabel, personName, employeeId }) {
  const name = personName != null ? String(personName).trim() : "";
  const no = employeeId != null ? String(employeeId).trim() : "";
  const isStranger =
    sub != null && FAIL_SUBS.has(Number(sub)) && !name && !no;
  return {
    isStranger,
    personName: name || (isStranger ? "陌生" : "—"),
    eventLabel: isStranger ? "陌生" : eventLabel,
  };
}

function getDoorEventLabel(eventType) {
  if (eventType === "entry") return "進入";
  if (eventType === "exit") return "離開";
  return "失敗";
}

function resolveDoorEventDisplay(result, direction) {
  if (result === "success" && (direction === "entry" || direction === "exit")) {
    return { eventType: direction, eventLabel: getDoorEventLabel(direction) };
  }
  const eventLabel = result === "unknown" ? "未知事件"
    : result === "success" ? "刷卡"
    : getDoorEventLabel("failed");
  return { eventType: "failed", eventLabel };
}

/** 營運事件摘要用語意（subEventType + 進／出場設備角色） */
function resolveOperationalAccessSemantics(payload, { deviceRole } = {}) {
  const sub = extractSubEventType(payload);
  if (sub != null && EVENT_LABEL_BY_SUB[sub]) {
    return EVENT_LABEL_BY_SUB[sub];
  }
  const verify = resolveVerifyMethodLabel(payload);
  if (sub != null && FAIL_SUBS.has(sub)) {
    return verify ? `${verify}驗證失敗` : "驗證失敗";
  }
  const role =
    deviceRole === "entry" ? "進場" : deviceRole === "exit" ? "出場" : null;
  if (verify) {
    return role ? `${verify}通過（${role}）` : `${verify}通過`;
  }
  if (role) return role;
  return "門禁事件";
}

/**
 * 攝影機人臉比對（face_recognition）營運事件摘要用語意
 * 複用門禁 sub 75／76＋進／出場角色，與 resolveOperationalAccessSemantics 一致
 */
function resolveFaceContrastOperationalAction({ matched, direction } = {}) {
  return resolveOperationalAccessSemantics(
    { subEventType: matched ? 75 : 76 },
    {
      deviceRole:
        direction === "entry" || direction === "exit" ? direction : null,
    },
  );
}

/** 門禁事件調閱跳窗文案（進入／離開／失敗） */
function resolveAccessEventPopupLabel(payload, { deviceRole } = {}) {
  const sub = extractSubEventType(payload);
  if (sub != null && (FAIL_SUBS.has(sub) || sub === 2078 || sub === 2079)) {
    return getDoorEventLabel("failed");
  }
  return getDoorEventLabel(deviceRole === "exit" ? "exit" : "entry");
}

/** 人臉驗證事件才帶抓拍（佔附圖單槽／顯示縮圖） */
function shouldQueueAccessEventPicture(payload) {
  const sub = extractSubEventType(payload);
  return sub != null && SUB_TYPES_WITH_SNAPSHOT.has(sub);
}

/** 顯示前：人臉事件且有 path 才回傳縮圖 URL */
function shouldDisplayAccessEventPicture(payload, picturePath) {
  const path = picturePath != null ? String(picturePath).trim() : "";
  if (!path) return false;
  return shouldQueueAccessEventPicture(payload);
}

module.exports = {
  extractSubEventType,
  extractAccessEventIdentity,
  resolveAccessControlEvent,
  resolveAccessStrangerDisplay,
  resolveVerifyMethodKey,
  resolveVerifyMethodLabel,
  normalizeMaskKey,
  resolveMaskLabel,
  resolveMaskCode,
  resolveAlcoholConcentration,
  formatAlcoholConcentrationDisplay,
  resolveOperationalAccessResult,
  resolveOperationalAccessSemantics,
  resolveFaceContrastOperationalAction,
  resolveAccessEventPopupLabel,
  shouldQueueAccessEventPicture,
  shouldDisplayAccessEventPicture,
  getDoorEventLabel,
  resolveDoorEventDisplay,
  FAIL_SUBS,
};
