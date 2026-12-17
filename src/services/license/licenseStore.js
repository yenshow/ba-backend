/**
 * 授權帳本持久化：單一 `system_settings.license_ledger`（一次 upsert＝原子寫入）。
 * 舊版分散儲存的 license_* key 不再讀取；開機時由 purgeLegacyKeys 清除。
 */
const settingsService = require("../platform/settingsService");
const logger = require("../../utils/logger").createLogger("licenseStore");
const { emptyLedger, normalizeLedger } = require("./licenseLedger");

const LEDGER_KEY = "license_ledger";

/** 舊版分散儲存的 key（已棄用；僅供開機清除） */
const LEGACY_KEYS = Object.freeze([
  "license_features",
  "license_quotas",
  "license_updated_at",
  "license_serial_number",
  "license_license_key",
  "license_activation_method",
  "license_device_fingerprint",
  "license_extension_keys",
  "license_entitlements",
]);

const CACHE_TTL_MS = 30_000;

let cache = { atMs: 0, ledger: null };

const invalidateCache = () => {
  cache = { atMs: 0, ledger: null };
};

/** 寫入帳本（單一 upsert）並更新快取 */
const saveLedger = async (ledger, description = "license ledger") => {
  const normalized = normalizeLedger(ledger);
  await settingsService.upsertSetting(
    LEDGER_KEY,
    JSON.stringify(normalized),
    description,
  );
  cache = { atMs: Date.now(), ledger: normalized };
  return normalized;
};

/**
 * 讀取帳本；不存在或格式不正確時回傳空帳本（尚未啟用）。
 * @returns {Promise<object>} 正規化後的帳本
 */
const loadLedger = async ({ bypassCache = false } = {}) => {
  if (!bypassCache && cache.ledger && Date.now() - cache.atMs < CACHE_TTL_MS) {
    return cache.ledger;
  }

  const settings = await settingsService.getSettingsByKeys([LEDGER_KEY]);
  const ledger = normalizeLedger(settings[LEDGER_KEY]);
  cache = { atMs: Date.now(), ledger };
  return ledger;
};

/** 重置：寫入空帳本 */
const clearLedger = async (description = "license reset") =>
  saveLedger(
    { ...emptyLedger(), meta: { ...emptyLedger().meta, updatedAt: new Date().toISOString() } },
    description,
  );

/**
 * 開機清除舊版 license_* key（冪等）。舊授權不再遷移，升級後需重新啟用。
 * @returns {Promise<number>} 實際清除的 key 數
 */
const purgeLegacyKeys = async () => {
  const existing = await settingsService.getSettingsByKeys([...LEGACY_KEYS]);
  let purged = 0;
  for (const key of LEGACY_KEYS) {
    if (existing[key] == null) continue;
    if (await settingsService.deleteSetting(key)) purged += 1;
  }
  if (purged > 0) {
    logger.warn("已清除舊版 license_* 設定（不再遷移；請以 LK 重新啟用授權）", {
      purged,
      module: "licenseStore",
    });
  }
  return purged;
};

/** 通用設定 API 不得讀寫的 key（授權只能經 /api/license*） */
const isProtectedSettingKey = (key) => key === LEDGER_KEY;

module.exports = {
  LEDGER_KEY,
  LEGACY_KEYS,
  isProtectedSettingKey,
  loadLedger,
  saveLedger,
  clearLedger,
  purgeLegacyKeys,
  invalidateCache,
};
