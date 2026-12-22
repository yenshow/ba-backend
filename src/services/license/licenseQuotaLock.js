/** 設備與型號採交易級額度鎖，多媒體席次採程序內鎖。 */

const db = require("../../database/db");

/** advisory lock 的固定 namespace（與其他功能的 lock 區隔） */
const QUOTA_LOCK_NAMESPACE = 92017401;

const chains = new Map();

/** 序列化共用同一個額度範圍的程序內操作。 */
const withQuotaLock = async (scope, task) => {
  const previous = chains.get(scope) ?? Promise.resolve();
  const run = previous.then(task);
  const tail = run.catch(() => {});
  chains.set(scope, tail);
  try {
    return await run;
  } finally {
    if (chains.get(scope) === tail) chains.delete(scope);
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

/** 沿用呼叫端交易，或建立一個涵蓋驗額與寫入的交易。 */
const withQuotaScopes = async (scope, task, transactionQuery) => {
  const scopes = [...new Set(Array.isArray(scope) ? scope : [scope])].sort();
  const lockedTask = async (query) => {
    for (const key of scopes) await lockQuotaInTransaction(query, key);
    return task(query);
  };
  return transactionQuery ? lockedTask(transactionQuery) : db.transaction(lockedTask);
};

module.exports = {
  withQuotaLock,
  withQuotaScopes,
  lockQuotaInTransaction,
};
