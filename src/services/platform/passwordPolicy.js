const crypto = require("crypto");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");

/** AUTH-04：NIST 取向 — 長度為主、本機黑名單；不加複雜度規則 */
const MIN_PASSWORD_CHARS = 15;
/** bcrypt 輸入上限；超過則拒絕（不截斷） */
const MAX_PASSWORD_BYTES = 72;

/** 常見弱密碼（小寫比對）；短於最低長度的值由長度規則拒絕。 */
const DENYLIST = new Set([
  "123456789012345",
  "qwertyuiopasdfg",
  "adminadminadmin",
  "letmeinletmein1",
  "changemechangeme",
  "welcomewelcome1",
  "aaaaaaaaaaaaaaa",
  "000000000000000",
  "111111111111111",
]);

/**
 * 新密碼規則（設密路徑專用；登入不檢查）
 * @param {unknown} password
 */
function validateNewPassword(password) {
  if (password == null || typeof password !== "string" || password.length === 0) {
    throwApiError(C.USER_CREDENTIALS_REQUIRED, "密碼為必填欄位");
  }

  const charLen = Array.from(password).length;
  if (charLen < MIN_PASSWORD_CHARS) {
    throwApiError(
      C.USER_PASSWORD_TOO_SHORT,
      `密碼長度至少需要 ${MIN_PASSWORD_CHARS} 個字元`,
    );
  }

  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    throwApiError(
      C.USER_PASSWORD_TOO_LONG,
      `密碼過長（上限 ${MAX_PASSWORD_BYTES} bytes UTF-8），請縮短後重試`,
    );
  }

  if (!password.trim() || DENYLIST.has(password.toLowerCase())) {
    throwApiError(
      C.USER_PASSWORD_COMMON,
      "密碼過於常見或已在阻擋清單中，請更換",
    );
  }
}

/**
 * 首次安裝與管理員重設使用的隨機暫密
 * @returns {string}
 */
function generateTemporaryPassword() {
  return `Tmp-${crypto.randomBytes(12).toString("hex")}`;
}

module.exports = {
  validateNewPassword,
  generateTemporaryPassword,
};
