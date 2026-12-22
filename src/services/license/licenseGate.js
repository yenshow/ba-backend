/**
 * 授權閘門（單一入口）：Feature 是否授權、額度上限、`open_all` 放寬、「未設額度」語意。
 * 所有額度斷言（設備、地點、多媒體席次…）都經由此處，避免各自讀授權與重複判斷。
 * 契約：docs/30-contracts/license-authorization.md §2.2、§3
 */
const licenseService = require("./licenseService");
const { normalizeFeatureKey } = require("./licenseFeatureKeys");
const {
  QUOTA_POOL_KEY,
  resolveLimit,
  resolvePoolLimit,
} = require("../../constants/licenseQuotaCatalog");
const C = require("../../utils/apiErrorCodes");
const { createApiError } = require("../../utils/apiErrors");

/**
 * 取得目前授權的檢查脈絡。
 * @returns {Promise<{
 *   openAll: boolean,
 *   isLicensed: (featureKey: string) => boolean,
 *   assertLicensed: (featureKey: string) => void,
 *   assertWithin: (featureKey: string, used: number) => void,
 *   limitOf: (featureKey: string) => number|null,
 *   poolLimit: () => number|null,
 *   assertPoolWithin: (used: number) => void,
 * }>}
 */
const getQuotaContext = async (query) => {
  const license = await licenseService.getLicenseState({ query });
  const openAll = license?.activationMethod === "open_all";
  const features = Array.isArray(license?.features) ? license.features : [];

  const isLicensed = (featureKey) => features.includes(featureKey);

  const assertLicensed = (featureKey) => {
    const key = normalizeFeatureKey(featureKey);
    if (!key || openAll) return;

    if (!licenseService.getActiveFeatureKeys().includes(key)) {
      throw createApiError(C.DEVICE_UNSUPPORTED_FEATURE, `不支援的 system_type：${key}`, {
        details: { feature: key },
      });
    }
    if (!isLicensed(key)) {
      throw createApiError(C.FEATURE_NOT_LICENSED, `未授權功能：${key}`, {
        details: { feature: key },
      });
    }
  };

  const limitOf = (featureKey) => resolveLimit(license?.quotas, featureKey);

  /** 台數上限檢查；上限 null＝不限，未設額度時依目錄預設（多媒體為 0，其餘不限） */
  const assertWithin = (featureKey, used) => {
    if (openAll) return;
    const max = limitOf(featureKey);
    if (max == null || used <= max) return;
    throw createApiError(C.LICENSE_QUOTA_EXCEEDED, "已達到授權配額上限", {
      statusCode: 403,
      details: { feature: featureKey, used, max },
    });
  };

  /** 共用點數池上限；null＝不限 */
  const poolLimit = () => resolvePoolLimit(license?.quotas);

  /** 共用點數池：寫入後的總用量不得超過池上限 */
  const assertPoolWithin = (used) => {
    if (openAll) return;
    const max = poolLimit();
    if (max == null || used <= max) return;
    throw createApiError(C.LICENSE_QUOTA_EXCEEDED, "已達到授權點數池上限", {
      statusCode: 403,
      details: { feature: QUOTA_POOL_KEY, used, max },
    });
  };

  return {
    openAll,
    isLicensed,
    assertLicensed,
    assertWithin,
    limitOf,
    poolLimit,
    assertPoolWithin,
  };
};

module.exports = { getQuotaContext };
