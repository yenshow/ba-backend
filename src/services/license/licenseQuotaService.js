/**
 * 授權額度斷言：Feature 閘門（licenseGate）＋用量快照（licenseUsage）。
 * 本檔只負責「寫入前檢查」，不含用量計算與授權讀取。
 * 契約：docs/30-contracts/license-authorization.md §2.5、§3
 */
const db = require("../../database/db");
const { getQuotaContext } = require("./licenseGate");
const { lockQuotaInTransaction, withQuotaScopes } = require("./licenseQuotaLock");
const {
  SNAPSHOT_PARTS,
  normalizeFeatureKey,
  parseJsonish,
  resolveQuotaFeature,
  countEnabledSensorPoints,
  loadUsageSnapshot,
  usedUnitsFor,
  usedRollCallDeviceIds,
  usedPoolPoints,
  findBoundPointConflicts,
  getUsageSummary,
} = require("./licenseUsage");
const { MODBUS_POINT_SYSTEM_TYPE_SET } = require("../../constants/licenseQuotaSystems");
const { QUOTA_POOL_KEY, isPoolPointFeature } = require("../../constants/licenseQuotaCatalog");
const config = require("../../config");
const C = require("../../utils/apiErrorCodes");
const { createApiError } = require("../../utils/apiErrors");

/** 池內點數 Feature 的寫入統一用共用池的鎖；其餘依 Feature 各自上鎖 */
const lockScopeOf = (featureKey) => (isPoolPointFeature(featureKey) ? QUOTA_POOL_KEY : featureKey);

const POOL_SNAPSHOT_PARTS = [SNAPSHOT_PARTS.devices, SNAPSHOT_PARTS.systems];

/**
 * 由設備型別／型號推出額度 Feature，並清掉舊版殘留的 `config.quotaFeature`（相容）。
 * 攝影機以型號分類為準，不另存、不覆寫。
 */
const resolveDeviceQuotaFeature = ({
  typeCode,
  categoryCode,
  modelConfig,
  deviceConfig,
} = {}) => {
  const cfg =
    deviceConfig && typeof deviceConfig === "object" ? deviceConfig : {};
  if (Object.prototype.hasOwnProperty.call(cfg, "quotaFeature")) {
    delete cfg.quotaFeature;
  }
  return {
    featureKey: resolveQuotaFeature({
      typeCode,
      categoryCode,
      modelConfig,
      deviceConfig: cfg,
    }),
  };
};

const assertFeatureLicensed = async (featureKey) => {
  const ctx = await getQuotaContext();
  ctx.assertLicensed(featureKey);
};

const assertDeviceWriteQuota = async ({
  featureKey,
  deviceConfig,
  modelConfig,
  excludeDeviceId = null,
} = {}) => {
  const key = normalizeFeatureKey(featureKey);
  if (!key) return;

  const ctx = await getQuotaContext();
  ctx.assertLicensed(key);
  if (ctx.openAll) return;

  const excludeDeviceIds = excludeDeviceId != null ? [excludeDeviceId] : [];

  if (isPoolPointFeature(key)) {
    if (ctx.poolLimit() == null) return;
    const snapshot = await loadUsageSnapshot({ parts: POOL_SNAPSHOT_PARTS });
    ctx.assertPoolWithin(
      usedPoolPoints(snapshot, {
        excludeDeviceIds,
        extraSensorPoints: countEnabledSensorPoints(deviceConfig, modelConfig),
      }),
    );
    return;
  }

  const snapshot = await loadUsageSnapshot({ parts: [SNAPSHOT_PARTS.devices] });
  ctx.assertWithin(key, usedUnitsFor(snapshot, key, { excludeDeviceIds }) + 1);
};

/**
 * 設備寫入：在額度範圍鎖內「檢查額度＋執行寫入」，避免並行寫入看到同一份剩餘額度。
 * featureKey 為空（不佔額度）時直接寫入。
 */
const runWithDeviceQuota = async (
  { featureKey, deviceConfig, modelConfig, excludeDeviceId = null } = {},
  write,
) => {
  const key = normalizeFeatureKey(featureKey);
  if (!key) return write();
  return withQuotaScopes(lockScopeOf(key), async () => {
    await assertDeviceWriteQuota({
      featureKey: key,
      deviceConfig,
      modelConfig,
      excludeDeviceId,
    });
    return write();
  });
};

const assertSystemQuotaWithinLimit = async ({
  query,
  systemType,
  nextConfig,
  excludeSystemId = null,
} = {}) => {
  const key = normalizeFeatureKey(systemType);
  if (!key) return;

  const ctx = await getQuotaContext();
  ctx.assertLicensed(key);
  if (ctx.openAll) return;

  const isRollCall = key === "roll_call";
  const isElevator = key === "elevator";
  if (!isRollCall && !isElevator && !MODBUS_POINT_SYSTEM_TYPE_SET.has(key)) return;

  // 交易內序列化同一額度範圍的「檢查＋寫入」，避免兩筆同時看到同一份剩餘額度
  await lockQuotaInTransaction(query, isRollCall ? key : QUOTA_POOL_KEY);

  if (isRollCall) {
    const snapshot = await loadUsageSnapshot({ query, parts: [SNAPSHOT_PARTS.systems] });
    const extra = Array.isArray(nextConfig?.device_ids) ? nextConfig.device_ids : [];
    const ids = usedRollCallDeviceIds(snapshot, {
      excludeSystemId,
      extraDeviceIds: extra,
    });
    ctx.assertWithin(key, ids.size);
    return;
  }

  // 基礎設施 Modbus 點與電梯樓層 DI 點：併入共用點數池
  const snapshot = await loadUsageSnapshot({ query, parts: POOL_SNAPSHOT_PARTS });

  if (!isElevator && nextConfig != null && config.license?.pointExclusivity !== false) {
    const conflicts = findBoundPointConflicts(snapshot, {
      systemType: key,
      config: nextConfig,
      excludeSystemId,
    });
    if (conflicts.length > 0) {
      throw createApiError(
        C.LICENSE_POINT_ALREADY_BOUND,
        "點位已被其他系統綁定（一點授權只能用於一處）",
        { details: { conflicts: conflicts.slice(0, 5), total: conflicts.length } },
      );
    }
  }

  ctx.assertPoolWithin(
    usedPoolPoints(snapshot, {
      excludeSystemId,
      extraSystem: nextConfig != null ? { systemType: key, config: nextConfig } : null,
    }),
  );
};

/** 型號改分類／參數後，該型號既有設備會改佔哪些額度（不含授權判斷） */
const resolveReclassImpact = async ({
  modelId,
  typeCode,
  existingCategoryCode,
  nextCategoryCode,
  nextModelConfig,
} = {}) => {
  const rows = await db.query(
    `SELECT d.id, d.type_code, d.config
     FROM active_devices d
     WHERE d.model_id = ?`,
    [modelId],
  );
  if (!rows?.length) return { affected: [], excludeDeviceIds: [] };

  const newModelCfg = parseJsonish(nextModelConfig);
  const newCat =
    nextCategoryCode !== undefined ? nextCategoryCode : existingCategoryCode;
  const excludeDeviceIds = rows
    .map((row) => Number(row.id))
    .filter((n) => Number.isFinite(n) && n > 0);

  const incoming = Object.create(null);
  for (const row of rows) {
    const deviceConfig = parseJsonish(row.config);
    const feature = resolveQuotaFeature({
      typeCode: row.type_code || typeCode,
      categoryCode: newCat,
      modelConfig: newModelCfg,
      deviceConfig,
    });
    if (!feature) continue;
    const amount =
      typeCode === "sensor" ? countEnabledSensorPoints(deviceConfig, newModelCfg) : 1;
    incoming[feature] = (incoming[feature] || 0) + amount;
  }

  const affected = Object.entries(incoming).filter(([, extra]) => extra > 0);
  return { affected, excludeDeviceIds };
};

const assertModelQuotaReclass = async (args = {}, impact = null) => {
  const { affected, excludeDeviceIds } = impact || (await resolveReclassImpact(args));
  if (affected.length === 0) return;

  const ctx = await getQuotaContext();
  if (ctx.openAll) return;

  const hasPool = affected.some(([key]) => isPoolPointFeature(key));
  const snapshot = await loadUsageSnapshot({
    parts: hasPool ? POOL_SNAPSHOT_PARTS : [SNAPSHOT_PARTS.devices],
  });
  let poolExtra = 0;
  for (const [key, extra] of affected) {
    ctx.assertLicensed(key);
    if (isPoolPointFeature(key)) {
      poolExtra += extra;
      continue;
    }
    ctx.assertWithin(key, usedUnitsFor(snapshot, key, { excludeDeviceIds }) + extra);
  }
  if (hasPool) {
    ctx.assertPoolWithin(
      usedPoolPoints(snapshot, { excludeDeviceIds, extraSensorPoints: poolExtra }),
    );
  }
};

/** 型號更新：在受影響額度範圍的鎖內「檢查＋寫入」 */
const runWithModelQuotaReclass = async (args, write) => {
  const impact = await resolveReclassImpact(args);
  if (impact.affected.length === 0) return write();
  return withQuotaScopes(
    impact.affected.map(([key]) => lockScopeOf(key)),
    async () => {
      await assertModelQuotaReclass(args, impact);
      return write();
    },
  );
};

const assertCameraStreamLicensed = async (device) => {
  const ctx = await getQuotaContext();
  if (ctx.openAll) return;
  if (ctx.isLicensed("surveillance")) return;

  const featureKey = resolveQuotaFeature({
    typeCode: device?.type_code,
    categoryCode: device?.model_category_code || device?.model?.category_code,
    modelConfig: parseJsonish(device?.model?.config),
    deviceConfig: parseJsonish(device?.config),
  });
  if (featureKey && ctx.isLicensed(featureKey)) return;

  const denied = featureKey || "surveillance";
  throw createApiError(C.FEATURE_NOT_LICENSED, `未授權功能：${denied}`, {
    details: { feature: denied },
  });
};

module.exports = {
  resolveDeviceQuotaFeature,
  getUsageSummary,
  assertFeatureLicensed,
  assertDeviceWriteQuota,
  runWithDeviceQuota,
  assertSystemQuotaWithinLimit,
  assertModelQuotaReclass,
  runWithModelQuotaReclass,
  assertCameraStreamLicensed,
};
