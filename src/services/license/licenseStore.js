/**
 * 授權帳本持久化：單一 `system_settings.license_ledger`（一次 upsert＝原子寫入）。
 */
const settingsService = require("../platform/settingsService");
const { emptyLedger, normalizeLedger } = require("./licenseLedger");

const LEDGER_KEY = "license_ledger";

const CACHE_TTL_MS = 30_000;

let cache = { atMs: 0, ledger: null };
let writeRevision = 0;

const invalidateCache = () => {
  writeRevision += 1;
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
  writeRevision += 1;
  cache = { atMs: Date.now(), ledger: normalized };
  return normalized;
};

/**
 * 讀取帳本；不存在或格式不正確時回傳空帳本（尚未啟用）。
 * @returns {Promise<object>} 正規化後的帳本
 */
const loadLedger = async ({ bypassCache = false, query } = {}) => {
  if (!bypassCache && cache.ledger && Date.now() - cache.atMs < CACHE_TTL_MS) {
    return cache.ledger;
  }

  const revision = writeRevision;
  const settings = await settingsService.getSettingsByKeys([LEDGER_KEY], query);
  // 資料庫讀取跨過授權寫入時，採用較新的帳本。
  if (revision !== writeRevision) return loadLedger({ query });
  const ledger = normalizeLedger(settings[LEDGER_KEY]);
  cache = { atMs: Date.now(), ledger };
  return ledger;
};

/** 重置：寫入空帳本 */
const clearLedger = async (description = "license reset") => {
  const ledger = emptyLedger();
  ledger.meta.updatedAt = new Date().toISOString();
  return saveLedger(ledger, description);
};

/** 通用設定 API 不得讀寫的 key（授權只能經 /api/license*） */
const isProtectedSettingKey = (key) => key === LEDGER_KEY;

module.exports = {
  LEDGER_KEY,
  isProtectedSettingKey,
  loadLedger,
  saveLedger,
  clearLedger,
  invalidateCache,
};
