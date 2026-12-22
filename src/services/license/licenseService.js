/**
 * 授權狀態門面：以授權帳本（licenseLedger／licenseStore）為唯一真相。
 * 有效 features／quotas 每次由帳本計算，不另存、不累加。
 * 契約：docs/30-contracts/license-authorization.md §3.2、§4
 */
const { setTimeout: delay } = require("node:timers/promises");
const config = require("../../config");
const {
  getActiveFeatureKeys,
  normalizeFeatureArray,
  normalizeQuotasObject,
  parseStringValue,
  validateQuotasStrict,
} = require("./licenseFeatureKeys");
const ledgerOps = require("./licenseLedger");
const licenseStore = require("./licenseStore");
const C = require("../../utils/apiErrorCodes");
const { createApiError } = require("../../utils/apiErrors");

/** 啟用方式：主 LK（整份取代）／副 LK（追加） */
const ACTIVATION_KINDS = Object.freeze({
  main: "main",
  extension: "extension",
});

const toLicenseState = (ledger) => ({
  ...ledgerOps.computeEffective(ledger),
  // 買斷制：到期欄位預留，目前固定未過期
  expired: false,
});

const openAllState = () => ({
  features: [...getActiveFeatureKeys()],
  quotas: {},
  expired: false,
  serialNumber: null,
  licenseKey: null,
  activationMethod: "open_all",
  deviceFingerprint: null,
  extensionKeys: [],
  licenseEntitlements: [],
});

async function getLicenseState({ bypassCache = false, query } = {}) {
  if (config.license && config.license.openAllFeatures === true) {
    return openAllState();
  }
  const ledger = await licenseStore.loadLedger({ bypassCache, query });
  return toLicenseState(ledger);
}

/** 帳本為「讀－改－寫」，同一程序內序列化，避免並行啟用互相覆蓋 */
let writeChain = Promise.resolve();
const runExclusive = (task) => {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => {});
  return run;
};

const isLedgerStorageError = (error) =>
  error?.code === C.SETTINGS_BATCH_GET_FAILED || error?.code === C.SETTINGS_UPSERT_FAILED;

/** 平台已回應成功，短暫的儲存失敗只重做本地帳本操作。 */
const persistOnlineWithRetry = async (persist) => {
  try {
    return await persist();
  } catch (error) {
    if (!isLedgerStorageError(error)) throw error;
  }

  await delay(150);
  try {
    return await persist();
  } catch (error) {
    if (!isLedgerStorageError(error)) throw error;
    throw createApiError(
      C.LICENSE_LOCAL_COMMIT_FAILED,
      "授權中心已接受啟用，本機無法確認帳本提交。請先重新載入授權狀態",
    );
  }
};

/**
 * 套用一次啟用並寫入帳本（單一原子寫入）。
 * @param {object} opts
 * @param {"main"|"extension"} opts.kind
 * @param {string|null|undefined} opts.licenseKey — main／extension 的 LK
 * @param {string} [opts.parentLicenseKey] — 副 LK 所屬主 LK
 * @param {string[]} opts.features
 * @param {object} [opts.quotas] — 該張 LK 自身的配額（主 LK 為基礎，副 LK 為增量）
 * @param {string|null} [opts.serialNumber] — 僅 main
 * @param {string|null} [opts.deviceFingerprint]
 * @param {string} [opts.localFingerprint] — 離線主 LK 使用本機指紋比對
 * @param {"online"|"offline"} [opts.method]
 * @param {string} [opts.description] — 稽核描述
 */
async function applyActivation({
  kind,
  licenseKey,
  parentLicenseKey,
  features,
  quotas,
  serialNumber,
  deviceFingerprint,
  localFingerprint,
  method,
  description,
} = {}) {
  if (!Object.values(ACTIVATION_KINDS).includes(kind)) {
    throw new Error(`未知的授權啟用類型：${kind}`);
  }
  const key = parseStringValue(licenseKey);
  if (!key) {
    throw createApiError(C.INVALID_LICENSE_PAYLOAD, "授權缺少 licenseKey");
  }
  const persist = async () => {
    const current = await licenseStore.loadLedger({ bypassCache: true });
    const fingerprint = parseStringValue(deviceFingerprint);
    if (kind === ACTIVATION_KINDS.extension) {
      const main = current.grants.find((grant) => grant.role === ledgerOps.GRANT_ROLES.main);
      if (!main?.licenseKey) {
        throw createApiError(C.LICENSE_MAIN_REQUIRED, "請先啟用主 License Key");
      }
      const parentKey = parseStringValue(parentLicenseKey);
      if (!parentKey || key === main.licenseKey) {
        throw createApiError(C.INVALID_LICENSE_PAYLOAD, "副授權須提供有效的 LK 與 parentLicenseKey");
      }
      if (parentKey !== main.licenseKey) {
        throw createApiError(C.LICENSE_PARENT_MISMATCH, "副授權所屬的主 LK 與帳本不符");
      }
    }

    const expectedFingerprint = kind === ACTIVATION_KINDS.extension
      ? current.meta.deviceFingerprint
      : localFingerprint;
    if (method === "offline" && !fingerprint) {
      throw createApiError(C.INVALID_LICENSE_PAYLOAD, "離線授權檔缺少 deviceFingerprint");
    }
    if (method === "offline" && fingerprint !== expectedFingerprint) {
      throw createApiError(C.OFFLINE_LICENSE_DEVICE_MISMATCH, "離線授權檔的設備指紋不符");
    }

    const quotaCheck = validateQuotasStrict(quotas);
    if (!quotaCheck.ok) {
      throw createApiError(C.LICENSE_QUOTA_INVALID, "授權配額須為非負安全整數", {
        details: { invalid: quotaCheck.invalid },
      });
    }
    const grantedFeatures = normalizeFeatureArray(features);
    const grantedQuotas = normalizeQuotasObject(quotas);
    const hasGrant = grantedFeatures.length > 0 ||
      (kind === ACTIVATION_KINDS.extension && Object.keys(grantedQuotas).length > 0);
    if (!Array.isArray(features) || !hasGrant) {
      throw createApiError(C.INVALID_LICENSE_PAYLOAD, "授權缺少有效的模組或配額");
    }

    const next =
      kind === ACTIVATION_KINDS.main
        ? ledgerOps.applyMain(current, {
            licenseKey: key,
            features: grantedFeatures,
            quotas: grantedQuotas,
            serialNumber,
            deviceFingerprint: fingerprint,
            method,
          })
        : ledgerOps.applyExtension(current, {
            licenseKey: key,
            features: grantedFeatures,
            quotas: grantedQuotas,
            method,
          });
    const state = toLicenseState(next);
    const aggregateCheck = validateQuotasStrict(state.quotas);
    if (!aggregateCheck.ok) {
      throw createApiError(C.LICENSE_QUOTA_INVALID, "累計授權配額超出安全整數範圍", {
        details: { invalid: aggregateCheck.invalid },
      });
    }
    await licenseStore.saveLedger(next, description || "license activation");
    return state;
  };
  return runExclusive(() => method === "online" ? persistOnlineWithRetry(persist) : persist());
}

async function resetLicenseState({ description } = {}) {
  return runExclusive(async () => {
    const ledger = await licenseStore.clearLedger(description || "license reset");
    return toLicenseState(ledger);
  });
}

const hasLicensedFeature = (features, key) =>
  Array.isArray(features) && features.includes(key);

/** 有效 features（帳本已正規化；open_all 時為全部 active keys） */
const getEffectiveLicensedFeatures = async () => {
  const { features } = await getLicenseState();
  return features || [];
};

/** 執行期 Feature Gate（open_all 時 features 已含全部 active keys） */
const isRuntimeFeatureLicensed = async (featureKey) => {
  const license = await getLicenseState();
  return hasLicensedFeature(license?.features, featureKey);
};

module.exports = {
  ACTIVATION_KINDS,
  getActiveFeatureKeys,
  getLicenseState,
  applyActivation,
  resetLicenseState,
  getEffectiveLicensedFeatures,
  hasLicensedFeature,
  isRuntimeFeatureLicensed,
};
