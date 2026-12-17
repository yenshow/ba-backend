/**
 * 額度「檢查＋寫入」的並行保護。
 *
 * - `withQuotaLock`：同一程序內，依額度範圍（Feature key）互斥，適用非交易寫入（設備、型號、多媒體席次）。
 * - `lockQuotaInTransaction`：交易內以 advisory lock 協調，適用已在交易中的寫入（地點配點、封存還原）。
 * - `withQuotaScopes`：非交易寫入的入口；範圍含共用點數池（`points_pool`）時會一併持有池的 advisory lock。
 *
 * 前提：單一後端程序（HA 為主備單寫）。兩種鎖不互相等待，不會死鎖。
 * 契約：docs/30-contracts/license-authorization.md §3.5
 */

const { QUOTA_POOL_KEY } = require("../../constants/licenseQuotaCatalog");

/** advisory lock 的固定 namespace（與其他功能的 lock 區隔） */
const QUOTA_LOCK_NAMESPACE = 92017401;

const chains = new Map();

/**
 * @param {string|string[]} scope — 額度範圍（Feature key；多個時固定排序後依序取鎖）
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 * @template T
 */
const withQuotaLock = async (scope, task) => {
  const scopes = [...new Set((Array.isArray(scope) ? scope : [scope]).filter(Boolean))].sort();
  if (scopes.length === 0) return task();

  const [first, ...rest] = scopes;
  const previous = chains.get(first) || Promise.resolve();
  const run = previous.then(
    () => (rest.length ? withQuotaLock(rest, task) : task()),
    () => (rest.length ? withQuotaLock(rest, task) : task()),
  );
  const tail = run.catch(() => {});
  chains.set(first, tail);
  try {
    return await run;
  } finally {
    if (chains.get(first) === tail) chains.delete(first);
  }
};

/** 交易內取得該額度範圍的 advisory lock（交易結束自動釋放） */
const lockQuotaInTransaction = async (query, featureKey) => {
  if (typeof query !== "function" || !featureKey) return;
  await query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
    QUOTA_LOCK_NAMESPACE,
    String(featureKey),
  ]);
};

/**
 * 非交易寫入（設備、型號）的額度鎖。範圍含共用點數池時，另在專用交易內持有池的 advisory lock
 * 直到寫入完成，使「地點配點交易」與「設備寫入」共用同一把池鎖、互相序列化。
 * @param {string|string[]} scope
 * @param {() => Promise<T>} task
 * @template T
 */
const withQuotaScopes = async (scope, task) => {
  const scopes = [...new Set((Array.isArray(scope) ? scope : [scope]).filter(Boolean))];
  if (!scopes.includes(QUOTA_POOL_KEY)) return withQuotaLock(scopes, task);
  const db = require("../../database/db");
  return withQuotaLock(scopes, () =>
    db.transaction(async (query) => {
      await lockQuotaInTransaction(query, QUOTA_POOL_KEY);
      return task();
    }),
  );
};

module.exports = {
  withQuotaLock,
  withQuotaScopes,
  lockQuotaInTransaction,
};
