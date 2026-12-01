/**
 * devices.config.password 欄位加解密（獨立 DEVICE_SECRETS_KEY）
 * 密文格式：enc:v1:<base64(iv||tag||ciphertext)>
 * 串流機 rtsp_url 內嵌密碼本批不遷移（API 遮罩 userinfo）。
 */
const crypto = require("crypto");
const config = require("../config");

const ENC_PREFIX = "enc:v1:";

function resolveDeviceKey() {
  const material = String(config.deviceSecrets?.key || "").trim();
  if (!material) {
    throw new Error("DEVICE_SECRETS_KEY 未設定");
  }
  return crypto.createHash("sha256").update(material).digest();
}

function encryptPlainPassword(plainText) {
  const raw = String(plainText ?? "");
  if (!raw) return "";

  const key = resolveDeviceKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(raw, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const packed = Buffer.concat([iv, tag, ciphertext]).toString("base64");
  return `${ENC_PREFIX}${packed}`;
}

function decryptPasswordField(value) {
  const raw = String(value ?? "");
  if (!raw) return "";
  if (!raw.startsWith(ENC_PREFIX)) return raw;

  const packed = raw.slice(ENC_PREFIX.length);
  const buf = Buffer.from(packed, "base64");
  if (buf.length <= 12 + 16) throw new Error("無效的設備密碼密文");

  const key = resolveDeviceKey();
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plain.toString("utf8");
}

function isEncryptedPassword(value) {
  return String(value ?? "").startsWith(ENC_PREFIX);
}

/** 寫入 DB 前：加密新密碼，沿用既有密文。 */
function sealDeviceConfigForStorage(config, existingPassword) {
  if (!config || typeof config !== "object") return config;
  const out = { ...config };
  delete out.password_set;
  if (
    typeof out.password === "string" &&
    out.password &&
    !(out.password === existingPassword && isEncryptedPassword(existingPassword))
  ) {
    out.password = encryptPlainPassword(out.password);
  }
  return out;
}

/** 連線用：回傳淺拷貝並解密 password */
function materializeDeviceConfig(config) {
  if (!config) return config;
  const parsed =
    typeof config === "string" ? JSON.parse(config) : { ...config };
  if (typeof parsed.password === "string" && parsed.password) {
    parsed.password = decryptPasswordField(parsed.password);
  }
  return parsed;
}

/** 更新時：新密碼空白／省略 → 沿用既有（可能已加密）；遮罩 RTSP 不覆寫 */
function mergeDeviceConfigPassword(incomingConfig, existingConfig) {
  if (!incomingConfig || typeof incomingConfig !== "object") return incomingConfig;
  const existing =
    existingConfig && typeof existingConfig === "object" ? existingConfig : {};
  const next = { ...incomingConfig };
  const incomingPwd =
    next.password == null ? "" : String(next.password);
  if (!incomingPwd.trim()) {
    if (existing.password) next.password = existing.password;
  }
  const incomingRtsp = String(next.rtsp_url || "");
  const rtspMasked = /rtsp:\/\/\*\*\*:\*\*\*@/i.test(incomingRtsp);
  if ((!incomingRtsp || rtspMasked) && existing.rtsp_url) {
    next.rtsp_url = existing.rtsp_url;
  }
  return next;
}

function maskRtspUserinfo(url) {
  const raw = String(url || "").trim();
  if (!raw) return raw;
  return raw.replace(/^(rtsp:\/\/)([^/@]+)@/i, "$1***:***@");
}

/** API 回應：不回明文 password；附 password_set；遮罩 rtsp_url */
function redactDeviceConfigForApi(config) {
  if (!config || typeof config !== "object") return config;
  const out = { ...config };
  const hasPassword =
    typeof out.password === "string" && out.password.length > 0;
  out.password_set = hasPassword;
  if ("password" in out) delete out.password;
  if (typeof out.rtsp_url === "string" && out.rtsp_url) {
    out.rtsp_url = maskRtspUserinfo(out.rtsp_url);
  }
  return out;
}

module.exports = {
  ENC_PREFIX,
  encryptPlainPassword,
  sealDeviceConfigForStorage,
  materializeDeviceConfig,
  mergeDeviceConfigPassword,
  redactDeviceConfigForApi,
};
