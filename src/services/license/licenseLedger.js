/**
 * 授權帳本（純函式，無 DB）。
 *
 * 唯一真相＝各張 LK 的明細（grants）。有效 features／quotas 一律由明細計算，
 * 同一張 LK 以 licenseKey upsert，因此重複套用天生冪等。
 * 契約：docs/30-contracts/license-authorization.md §3.2、§4.2
 */
const {
  quotaFieldOf,
  parseStringValue,
  normalizeFeatureArray,
  normalizeQuotasObject,
} = require("./licenseFeatureKeys");
const LEDGER_VERSION = 1;

const GRANT_ROLES = Object.freeze({
  main: "main",
  extension: "extension",
});
const GRANT_ROLE_SET = new Set(Object.values(GRANT_ROLES));

const emptyMeta = () => ({
  serialNumber: null,
  deviceFingerprint: null,
  activationMethod: null,
  updatedAt: null,
});

const emptyLedger = () => ({
  version: LEDGER_VERSION,
  grants: [],
  meta: emptyMeta(),
});

const toIsoOrNull = (value) => {
  const raw = parseStringValue(value);
  return raw ?? null;
};

const normalizeGrant = (raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!GRANT_ROLE_SET.has(raw.role)) return null;
  return {
    role: raw.role,
    licenseKey: parseStringValue(raw.licenseKey),
    features: normalizeFeatureArray(raw.features),
    quotas: normalizeQuotasObject(raw.quotas),
    activatedAt: toIsoOrNull(raw.activatedAt),
    method: parseStringValue(raw.method),
  };
};

const normalizeMeta = (raw) => {
  const meta = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    serialNumber: parseStringValue(meta.serialNumber),
    deviceFingerprint: parseStringValue(meta.deviceFingerprint),
    activationMethod: parseStringValue(meta.activationMethod),
    updatedAt: toIsoOrNull(meta.updatedAt),
  };
};

/** 接受物件或 JSON 字串；格式不正確時回傳空帳本 */
const normalizeLedger = (raw) => {
  let value = raw;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return emptyLedger();
    try {
      value = JSON.parse(text);
    } catch {
      return emptyLedger();
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return emptyLedger();
  }
  const grants = (Array.isArray(value.grants) ? value.grants : [])
    .map(normalizeGrant)
    .filter(Boolean);
  return { version: LEDGER_VERSION, grants, meta: normalizeMeta(value.meta) };
};

/** 逐 key 加總各 grant 有定義的值（grant.quotas 已正規化）；沒有人定義的 key 視為不限 */
const sumGrantQuotas = (grants) => {
  const totals = {};
  for (const grant of grants) {
    for (const [key, entry] of Object.entries(grant.quotas)) {
      const field = quotaFieldOf(key);
      totals[key] = { [field]: (totals[key]?.[field] ?? 0) + entry[field] };
    }
  }
  return totals;
};

const unionFeatures = (grants) => {
  const set = new Set();
  for (const grant of grants) for (const key of grant.features) set.add(key);
  return normalizeFeatureArray([...set]);
};

const cloneGrant = (grant) => ({
  licenseKey: grant.licenseKey,
  role: grant.role,
  features: [...grant.features],
  quotas: normalizeQuotasObject(grant.quotas),
  activatedAt: grant.activatedAt,
  method: grant.method,
});

/** 由帳本計算對外授權狀態（不含 `expired`、`usage`、`canActivate`） */
const computeEffective = (ledger) => {
  const { grants, meta } = normalizeLedger(ledger);
  const main = grants.find((g) => g.role === GRANT_ROLES.main);
  return {
    features: unionFeatures(grants),
    quotas: sumGrantQuotas(grants),
    serialNumber: meta.serialNumber,
    licenseKey: main?.licenseKey ?? null,
    activationMethod: meta.activationMethod,
    deviceFingerprint: meta.deviceFingerprint,
    extensionKeys: grants
      .filter((g) => g.role === GRANT_ROLES.extension && g.licenseKey)
      .map((g) => g.licenseKey),
    licenseEntitlements: grants.map((g) => ({
      licenseKey: g.licenseKey,
      role: g.role,
      features: [...g.features],
      quotas: normalizeQuotasObject(g.quotas),
    })),
  };
};

const withMeta = (ledger, patch, now) => ({
  ...ledger,
  meta: { ...ledger.meta, ...patch, updatedAt: now },
});

const nowIso = (now) => (now instanceof Date ? now : new Date(now ?? Date.now())).toISOString();

const buildGrant = ({ licenseKey, role, features, quotas, method, now }) => ({
  licenseKey: parseStringValue(licenseKey),
  role,
  features: normalizeFeatureArray(features),
  quotas: normalizeQuotasObject(quotas),
  activatedAt: now,
  method: parseStringValue(method),
});

/** 主 LK 啟用（線上或離線首次）：整份取代，等同重置所有副 LK */
const applyMain = (
  ledger,
  { licenseKey, features, quotas, serialNumber, deviceFingerprint, method, now } = {},
) => {
  const at = nowIso(now);
  const grant = buildGrant({
    licenseKey,
    role: GRANT_ROLES.main,
    features,
    quotas,
    method,
    now: at,
  });
  return {
    version: LEDGER_VERSION,
    grants: [grant],
    meta: {
      serialNumber: parseStringValue(serialNumber),
      deviceFingerprint: parseStringValue(deviceFingerprint),
      activationMethod: grant.method,
      updatedAt: at,
    },
  };
};

/** 副 LK 追加：依 licenseKey upsert（沿用既有 role），重複套用只覆蓋該筆 */
const applyExtension = (
  ledger,
  { licenseKey, features, quotas, deviceFingerprint, method, now } = {},
) => {
  const key = parseStringValue(licenseKey);
  if (!key) {
    throw new Error("applyExtension 需要 licenseKey");
  }
  const base = normalizeLedger(ledger);
  const at = nowIso(now);
  const index = base.grants.findIndex((g) => g.licenseKey === key);
  const role = index >= 0 ? base.grants[index].role : GRANT_ROLES.extension;
  const grant = buildGrant({ licenseKey: key, role, features, quotas, method, now: at });

  const grants = base.grants.map(cloneGrant);
  if (index >= 0) grants[index] = grant;
  else grants.push(grant);

  const fingerprint = parseStringValue(deviceFingerprint);
  return withMeta(
    { ...base, grants },
    fingerprint ? { deviceFingerprint: fingerprint } : {},
    at,
  );
};

module.exports = {
  LEDGER_VERSION,
  GRANT_ROLES,
  emptyLedger,
  normalizeLedger,
  computeEffective,
  applyMain,
  applyExtension,
};
