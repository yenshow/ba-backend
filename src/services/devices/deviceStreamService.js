/**
 * 設備串流服務（以 deviceId 驅動，透過 MediaMTX 提供 WebRTC）
 * 火災檢測可另開 variant=thermal（熱成像 RTSP path）。
 */
const deviceService = require("./deviceService");
const mediaMTXService = require("../communication/mediaMTXService");
const logger = require("../../utils/logger").createLogger("Device Stream");
const mediaMTXConfigSyncService = require("../communication/mediaMTXConfigSyncService");
const C = require("../../utils/apiErrorCodes");
const { createApiError } = require("../../utils/apiErrors");
const licenseQuotaService = require("../license/licenseQuotaService");
const {
  resolveCameraRtspUrl,
  isThermalStreamVariant,
} = require("../../utils/cameraRtsp");

const startInFlightByKey = new Map();

const streamKey = (deviceId, variant) => `${deviceId}:${variant}`;

async function getCameraDevice(deviceId) {
  const { device } = await deviceService.getDeviceById(deviceId);
  const typeCode = (device.type_code || "").toLowerCase();
  if (typeCode !== "camera") {
    throw createApiError(C.DEVICE_NOT_CAMERA, "此設備並非攝影機類型");
  }
  return { device };
}

/**
 * @param {number} deviceId
 * @param {'visible'|'thermal'} [variant='visible']
 */
async function getCameraRtspUrl(deviceId, variant = "visible") {
  const { device } = await getCameraDevice(deviceId);
  const rtspUrl = resolveCameraRtspUrl(device.config, variant);
  if (!rtspUrl || !rtspUrl.toLowerCase().startsWith("rtsp://")) {
    throw createApiError(
      C.DEVICE_RTSP_URL_MISSING,
      variant === "thermal"
        ? "此攝影機未設定熱成像 RTSP（thermal_rtsp_url 或可由可見光 Channels/1xx 推導 2xx）"
        : "此攝影機未設定 rtsp_url，無法啟動 WebRTC 串流",
    );
  }
  return { device, rtspUrl, variant };
}

/**
 * @param {number} deviceId
 * @param {{ variant?: string }} [options]
 */
async function startStream(deviceId, options = {}) {
  const variant = isThermalStreamVariant(options.variant) ? "thermal" : "visible";
  const key = streamKey(deviceId, variant);
  if (startInFlightByKey.has(key)) {
    return await startInFlightByKey.get(key);
  }

  const task = (async () => {
    const { device, rtspUrl } = await getCameraRtspUrl(deviceId, variant);
    await licenseQuotaService.assertCameraStreamLicensed(device);
    const pathName = mediaMTXService.pathNameFromDeviceId(deviceId, variant);
    const playback = mediaMTXService.buildWebrtcPlayback(pathName);

    const items = await mediaMTXService.listPaths();
    if (items.some((p) => p.name === pathName)) {
      logger.debug("攝影機串流已在運行中，略過重啟", {
        deviceId,
        deviceName: device.name,
        pathName,
        variant,
      });
      return {
        streamId: pathName,
        pathName,
        variant,
        webrtcUrl: playback.webrtcUrl,
        webrtcPort: playback.webrtcPort,
        status: "running",
      };
    }

    await mediaMTXConfigSyncService.syncSingleCameraPath(deviceId, rtspUrl, {
      variant,
    });
    logger.info("攝影機串流已同步（fallback）", {
      deviceId,
      deviceName: device.name,
      pathName,
      variant,
    });
    return {
      streamId: pathName,
      pathName,
      variant,
      webrtcUrl: playback.webrtcUrl,
      webrtcPort: playback.webrtcPort,
      status: "running",
    };
  })();

  startInFlightByKey.set(key, task);
  try {
    return await task;
  } finally {
    startInFlightByKey.delete(key);
  }
}

async function stopStream(deviceId, options = {}) {
  await getCameraDevice(deviceId);
  const variant = isThermalStreamVariant(options.variant) ? "thermal" : "visible";
  const pathName = mediaMTXService.pathNameFromDeviceId(deviceId, variant);
  logger.debug("停止串流：略過 removePath（保留 path）", { deviceId, pathName, variant });
  logger.info("攝影機串流已停止", { deviceId, pathName, variant });
}

async function getStreamStatus(deviceId, options = {}) {
  await getCameraDevice(deviceId);
  const variant = isThermalStreamVariant(options.variant) ? "thermal" : "visible";
  const pathName = mediaMTXService.pathNameFromDeviceId(deviceId, variant);
  const playback = mediaMTXService.buildWebrtcPlayback(pathName);
  const items = await mediaMTXService.listPaths();
  const found = items.some((p) => p.name === pathName);
  return {
    streamId: pathName,
    pathName,
    variant,
    webrtcUrl: playback.webrtcUrl,
    webrtcPort: playback.webrtcPort,
    status: found ? "running" : "stopped",
  };
}

module.exports = {
  startStream,
  stopStream,
  getStreamStatus,
  getCameraRtspUrl,
};
