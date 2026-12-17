/**
 * 授權狀態門面：以授權帳本（licenseLedger／licenseStore）為唯一真相。
 * 有效 features／quotas 每次由帳本計算，不另存、不累加。
 * 契約：docs/30-contracts/license-authorization.md §3.2、§4
 */
const config = require("../../config");
const { getActiveFeatureKeys, validateQuotasStrict } = require("./licenseFeatureKeys");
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

async function getLicenseState({ bypassCache = false } = {}) {
  if (config.license && config.license.openAllFeatures === true) {
    return openAllState();
  }
  const ledger = await licenseStore.loadLedger({ bypassCache });
  return toLicenseState(ledger);
}

/** 帳本為「讀－改－寫」，同一程序內序列化，避免並行啟用互相覆蓋 */
let writeChain = Promise.resolve();
const runExclusive = (task) => {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => {});
  return run;
};

/**
 * 套用一次啟用並寫入帳本（單一原子寫入）。
 * @param {object} opts
 * @param {"main"|"extension"} opts.kind
 * @param {string|null|undefined} opts.licenseKey — main／extension 的 LK
 * @param {string[]} opts.features
 * @param {object} [opts.quotas] — 該張 LK 自身的配額（主 LK 為基礎，副 LK 為增量）
 * @param {string|null} [opts.serialNumber] — 僅 main
 * @param {string|null} [opts.deviceFingerprint]
 * @param {"online"|"offline"} [opts.method]
 * @param {string} [opts.description] — 稽核描述
 */
async function applyActivation({
  kind,
  licenseKey,
  features,
  quotas,
  serialNumber,
  deviceFingerprint,
  method,
  description,
} = {}) {
  if (!Object.values(ACTIVATION_KINDS).includes(kind)) {
    throw new Error(`未知的授權啟用類型：${kind}`);
  }
  // 無效配額一律拒收（不寫帳本，保留原本有效的本地授權）
  const quotaCheck = validateQuotasStrict(quotas);
  if (!quotaCheck.ok) {
    throw createApiError(
      C.LICENSE_QUOTA_INVALID,
      "授權配額值無效（須為非負整數），已保留原本授權",
      { details: { invalid: quotaCheck.invalid } },
    );
  }
  return runExclusive(async () => {
    const current = await licenseStore.loadLedger({ bypassCache: true });
    if (
      kind === ACTIVATION_KINDS.extension &&
      !ledgerOps.computeEffective(current).licenseKey
    ) {
      throw createApiError(
        C.LICENSE_MAIN_REQUIRED,
        "尚未啟用主 License Key，無法追加副 License Key",
      );
    }
    const next =
      kind === ACTIVATION_KINDS.main
        ? ledgerOps.applyMain(current, {
            licenseKey,
            features,
            quotas,
            serialNumber,
            deviceFingerprint,
            method,
          })
        : ledgerOps.applyExtension(current, {
            licenseKey,
            features,
            quotas,
            deviceFingerprint,
            method,
          });
    const saved = await licenseStore.saveLedger(next, description || "license activation");
    return toLicenseState(saved);
  });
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
