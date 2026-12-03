/**
 * 人流統計地點設定驗證（people_counting system_config / API payload）
 */
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const { peopleCounting: yscpFeature } = require("../../utils/yscpSystemFeature");
const { ensureIntArray } = require("../location/locationShared");

const optionalPositiveDeviceId = (value, label) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throwApiError(
      C.PEOPLE_COUNTING_VALIDATION_FAILED,
      `${label}須為有效設備 ID`,
    );
  }
  return Math.trunc(n);
};
const {
  normalizeCameraMode,
  normalizePeopleCountingDataSource,
  CAMERA_MODE,
  DATA_SOURCE,
} = require("./peopleCountingConfig");
const {
  toApiSoyalBindings,
  soyalEndpointKey,
} = require("../accessControl/soyal/soyalMappingUtils");

/**
 * 驗證地點資料（API camelCase）
 * @param {Object} locationData
 * @param {boolean} isUpdate
 */
function validateLocationData(locationData, isUpdate = false) {
  const {
    name,
    zoneId,
    personGroupIds,
    entryDoorIds,
    exitDoorIds,
    dataSource = DATA_SOURCE.YSCP,
    entryDeviceIds,
    exitDeviceIds,
    cameraDeviceIds,
    entryCameraDeviceIds,
    exitCameraDeviceIds,
    cameraMode,
    entryEventCameraDeviceId,
    entryEventCameraNvrTrackId,
    exitEventCameraDeviceId,
    exitEventCameraNvrTrackId,
    entrySoyalDeviceId,
    exitSoyalDeviceId,
    entrySoyalArea,
    entrySoyalNode,
    entrySoyalDoor,
    entrySoyalIoBank,
    exitSoyalArea,
    exitSoyalNode,
    exitSoyalDoor,
    exitSoyalIoBank,
  } = locationData;

  if (!name?.trim()) {
    throwApiError(C.PEOPLE_COUNTING_VALIDATION_FAILED, "地點名稱不能為空");
  }
  if (!isUpdate && !zoneId) {
    throwApiError(C.PEOPLE_COUNTING_VALIDATION_FAILED, "區域 ID 不能為空");
  }

  const effectiveDataSource = normalizePeopleCountingDataSource(dataSource);

  if (yscpFeature.shouldSkipYscp(effectiveDataSource)) {
    throwApiError(
      C.PEOPLE_COUNTING_VALIDATION_FAILED,
      "YSCP 人流資料源已關閉，請改用門禁設備或攝影機人流",
    );
  }

  if (effectiveDataSource === DATA_SOURCE.YSCP) {
    if (!isUpdate) {
      if (!Array.isArray(personGroupIds) || personGroupIds.length === 0) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "至少需要選擇一個人員群組",
        );
      }
      if (!Array.isArray(entryDoorIds) || entryDoorIds.length === 0) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "至少需要選擇一個入口設備",
        );
      }
      if (!Array.isArray(exitDoorIds) || exitDoorIds.length === 0) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "至少需要選擇一個出口設備",
        );
      }
    }
    if (isUpdate && personGroupIds !== undefined) {
      if (!Array.isArray(personGroupIds) || personGroupIds.length === 0) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "至少需要選擇一個人員群組",
        );
      }
    }
    if (
      entryDoorIds !== undefined &&
      (!Array.isArray(entryDoorIds) || entryDoorIds.length === 0)
    ) {
      throwApiError(
        C.PEOPLE_COUNTING_VALIDATION_FAILED,
        "至少需要選擇一個入口設備",
      );
    }
    if (
      exitDoorIds !== undefined &&
      (!Array.isArray(exitDoorIds) || exitDoorIds.length === 0)
    ) {
      throwApiError(
        C.PEOPLE_COUNTING_VALIDATION_FAILED,
        "至少需要選擇一個出口設備",
      );
    }
    const entrySet = new Set(
      (Array.isArray(entryDoorIds) ? entryDoorIds : [])
        .map((id) => Number(id))
        .filter((n) => Number.isFinite(n) && n > 0),
    );
    const exitSet = new Set(
      (Array.isArray(exitDoorIds) ? exitDoorIds : [])
        .map((id) => Number(id))
        .filter((n) => Number.isFinite(n) && n > 0),
    );
    for (const id of entrySet) {
      if (exitSet.has(id)) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "入口和出口不能包含同一個設備",
        );
      }
    }
  } else if (effectiveDataSource === DATA_SOURCE.SOYAL) {
    const touchingSoyal =
      !isUpdate ||
      entrySoyalDeviceId !== undefined ||
      exitSoyalDeviceId !== undefined ||
      entrySoyalNode !== undefined ||
      exitSoyalNode !== undefined ||
      entrySoyalDoor !== undefined ||
      exitSoyalDoor !== undefined ||
      entrySoyalArea !== undefined ||
      exitSoyalArea !== undefined;
    if (touchingSoyal) {
      const soyal = toApiSoyalBindings({
        entry_soyal_device_id: entrySoyalDeviceId,
        exit_soyal_device_id: exitSoyalDeviceId,
        entry_soyal_area: entrySoyalArea,
        entry_soyal_node: entrySoyalNode,
        entry_soyal_door: entrySoyalDoor,
        entry_soyal_io_bank: entrySoyalIoBank,
        exit_soyal_area: exitSoyalArea,
        exit_soyal_node: exitSoyalNode,
        exit_soyal_door: exitSoyalDoor,
        exit_soyal_io_bank: exitSoyalIoBank,
      });
      if (soyal.entrySoyalDeviceId == null) {
        throwApiError(C.PEOPLE_COUNTING_VALIDATION_FAILED, "請選擇 701 主機");
      }
      if (!soyal.entrySoyalNode || soyal.entrySoyalNode < 1) {
        throwApiError(C.PEOPLE_COUNTING_VALIDATION_FAILED, "請填寫入口站號");
      }
      if (!soyal.exitSoyalNode || soyal.exitSoyalNode < 1) {
        throwApiError(C.PEOPLE_COUNTING_VALIDATION_FAILED, "請填寫出口站號");
      }
      const entryKey = soyalEndpointKey({
        deviceId: soyal.entrySoyalDeviceId,
        area: soyal.entrySoyalArea,
        node: soyal.entrySoyalNode,
        door: soyal.entrySoyalDoor,
      });
      const exitKey = soyalEndpointKey({
        deviceId: soyal.exitSoyalDeviceId,
        area: soyal.exitSoyalArea,
        node: soyal.exitSoyalNode,
        door: soyal.exitSoyalDoor,
      });
      if (entryKey === exitKey) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "入口與出口請選擇不同 Area／站號／門",
        );
      }
    }
  } else if (effectiveDataSource === DATA_SOURCE.ACCESS_CONTROL) {
    if (
      !isUpdate &&
      (!Array.isArray(entryDeviceIds) || entryDeviceIds.length === 0)
    ) {
      throwApiError(
        C.PEOPLE_COUNTING_VALIDATION_FAILED,
        "至少需要選擇一個門禁入口設備",
      );
    }
    if (
      !isUpdate &&
      (!Array.isArray(exitDeviceIds) || exitDeviceIds.length === 0)
    ) {
      throwApiError(
        C.PEOPLE_COUNTING_VALIDATION_FAILED,
        "至少需要選擇一個門禁出口設備",
      );
    }
    if (
      isUpdate &&
      entryDeviceIds !== undefined &&
      (!Array.isArray(entryDeviceIds) || entryDeviceIds.length === 0)
    ) {
      throwApiError(
        C.PEOPLE_COUNTING_VALIDATION_FAILED,
        "至少需要選擇一個門禁入口設備",
      );
    }
    if (
      isUpdate &&
      exitDeviceIds !== undefined &&
      (!Array.isArray(exitDeviceIds) || exitDeviceIds.length === 0)
    ) {
      throwApiError(
        C.PEOPLE_COUNTING_VALIDATION_FAILED,
        "至少需要選擇一個門禁出口設備",
      );
    }
    const entrySet = new Set(
      (Array.isArray(entryDeviceIds) ? entryDeviceIds : [])
        .map((id) => Number(id))
        .filter((n) => Number.isFinite(n) && n > 0),
    );
    const exitSet = new Set(
      (Array.isArray(exitDeviceIds) ? exitDeviceIds : [])
        .map((id) => Number(id))
        .filter((n) => Number.isFinite(n) && n > 0),
    );
    for (const id of entrySet) {
      if (exitSet.has(id)) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "入口和出口不能包含同一個設備",
        );
      }
    }
    optionalPositiveDeviceId(entryEventCameraDeviceId, "入口事件調閱攝影機");
    optionalPositiveDeviceId(exitEventCameraDeviceId, "出口事件調閱攝影機");
    for (const [label, deviceId, trackId] of [
      ["入口", entryEventCameraDeviceId, entryEventCameraNvrTrackId],
      ["出口", exitEventCameraDeviceId, exitEventCameraNvrTrackId],
    ]) {
      if (trackId == null) continue;
      if (!Number.isSafeInteger(trackId) || trackId <= 0) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          `${label}調閱的 NVR 通道 ID 須為正整數`,
        );
      }
      // 部分更新在地點服務合併既有設備後再驗證配對。
      if (deviceId === null || (!isUpdate && deviceId === undefined)) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          `${label}調閱的 NVR 通道須搭配 NVR 設備`,
        );
      }
    }
  } else if (effectiveDataSource === DATA_SOURCE.ISAPI_CAMERA) {
    const mode = normalizeCameraMode(cameraMode);
    if (cameraMode !== undefined) {
      const raw = String(cameraMode || "").trim();
      if (
        raw !== "" &&
        raw !== CAMERA_MODE.PEOPLE_COUNTING &&
        raw !== CAMERA_MODE.FACE_RECOGNITION
      ) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "攝影機模式須為 people_counting 或 face_recognition",
        );
      }
    }

    if (mode === CAMERA_MODE.FACE_RECOGNITION) {
      const entryCam = ensureIntArray(entryCameraDeviceIds);
      const exitCam = ensureIntArray(exitCameraDeviceIds);
      const touchingEntryExit =
        entryCameraDeviceIds !== undefined ||
        exitCameraDeviceIds !== undefined ||
        !isUpdate;

      if (touchingEntryExit) {
        if (entryCam.length === 0) {
          throwApiError(
            C.PEOPLE_COUNTING_VALIDATION_FAILED,
            "人臉辨識模式至少需要選擇一台入口攝影機",
          );
        }
        if (exitCam.length === 0) {
          throwApiError(
            C.PEOPLE_COUNTING_VALIDATION_FAILED,
            "人臉辨識模式至少需要選擇一台出口攝影機",
          );
        }
        const entrySet = new Set(entryCam);
        for (const id of exitCam) {
          if (entrySet.has(id)) {
            throwApiError(
              C.PEOPLE_COUNTING_VALIDATION_FAILED,
              "入口與出口攝影機不能為同一設備",
            );
          }
        }
      }
    } else {
      const cameraIds = ensureIntArray(cameraDeviceIds);
      if (!isUpdate && cameraIds.length === 0) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "至少需要選擇一台攝影機設備",
        );
      }
      if (isUpdate && cameraDeviceIds !== undefined && cameraIds.length === 0) {
        throwApiError(
          C.PEOPLE_COUNTING_VALIDATION_FAILED,
          "至少需要選擇一台攝影機設備",
        );
      }
    }
  }
}

/**
 * 驗證 DB system_config（snake_case），供 location_systems 寫入前使用
 * @param {object} systemConfig
 * @param {{ name: string, zoneId?: number|string, isUpdate?: boolean }} context
 */
function validatePeopleCountingSystemConfig(systemConfig, context) {
  const cfg = systemConfig && typeof systemConfig === "object" ? systemConfig : {};
  const dataSource = normalizePeopleCountingDataSource(cfg.data_source);
  validateLocationData(
    {
      name: context.name,
      zoneId: context.zoneId,
      personGroupIds: ensureIntArray(cfg.person_group_ids),
      entryDoorIds: ensureIntArray(cfg.entry_door_ids),
      exitDoorIds: ensureIntArray(cfg.exit_door_ids),
      dataSource,
      entryDeviceIds: ensureIntArray(cfg.entry_device_ids),
      exitDeviceIds: ensureIntArray(cfg.exit_device_ids),
      cameraDeviceIds: ensureIntArray(cfg.camera_device_ids),
      entryCameraDeviceIds: ensureIntArray(cfg.entry_camera_device_ids),
      exitCameraDeviceIds: ensureIntArray(cfg.exit_camera_device_ids),
      preferRegion: cfg.prefer_region,
      cameraMode: normalizeCameraMode(cfg.camera_mode),
      entryEventCameraDeviceId: cfg.entry_event_camera_device_id,
      entryEventCameraNvrTrackId: cfg.entry_event_camera_nvr_track_id,
      exitEventCameraDeviceId: cfg.exit_event_camera_device_id,
      exitEventCameraNvrTrackId: cfg.exit_event_camera_nvr_track_id,
      ...(dataSource === DATA_SOURCE.SOYAL ? toApiSoyalBindings(cfg) : {}),
    },
    context.isUpdate === true,
  );
}

module.exports = {
  validateLocationData,
  validatePeopleCountingSystemConfig,
};
