/**
 * 攝影機 RTSP 輔助：火災檢測雙光譜（可見光／熱成像）路徑推導。
 * 海康式 Channels/{channel}{stream}：1xx 可見光、2xx 熱成像；stream 01 主／02 子。
 */

const normalizeRtsp = (value) =>
  String(value || "")
    .replace(/\r?\n/g, "")
    .trim();

/** @param {string} rtspUrl @returns {string} */
const deriveThermalRtspUrl = (rtspUrl) => {
  const raw = normalizeRtsp(rtspUrl);
  if (!raw) return "";
  const next = raw.replace(
    /\/Channels\/(\d)(\d{2})\b/i,
    (_m, _ch, stream) => `/Channels/2${stream}`,
  );
  return next === raw ? "" : next;
};

/**
 * @param {object|null|undefined} config
 * @param {'visible'|'thermal'} [variant='visible']
 */
const resolveCameraRtspUrl = (config, variant = "visible") => {
  const cfg = config && typeof config === "object" ? config : {};
  const visible = normalizeRtsp(cfg.rtsp_url);
  if (variant !== "thermal") return visible;
  const explicit = normalizeRtsp(cfg.thermal_rtsp_url);
  if (explicit.toLowerCase().startsWith("rtsp://")) return explicit;
  return deriveThermalRtspUrl(visible);
};

/** @param {number} deviceId @param {'visible'|'thermal'} [variant='visible'] */
const pathNameFromDeviceId = (deviceId, variant = "visible") => {
  const base = `device-${deviceId}`;
  return variant === "thermal" ? `${base}-thermal` : base;
};

const isThermalStreamVariant = (value) =>
  String(value || "")
    .trim()
    .toLowerCase() === "thermal";

module.exports = {
  normalizeRtsp,
  deriveThermalRtspUrl,
  resolveCameraRtspUrl,
  pathNameFromDeviceId,
  isThermalStreamVariant,
};
