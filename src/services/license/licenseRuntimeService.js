/**
 * 依 License 協調背景監控、環境彙總、ISAPI Hub、梯控 SDK 與日排程。
 * 觸發：後端啟動、授權啟用/重置（見 licenseRoutes）。
 */
const logger = require("../../utils/logger").createLogger("licenseRuntime");
const licenseService = require("./licenseService");
const backgroundMonitor = require("../monitoring/backgroundMonitor");
const {
  getLicensedMonitoringTasks,
} = require("../monitoring/monitoringTaskRegistry");
const {
  startEnvironmentAggregationScheduler,
  stopEnvironmentAggregationScheduler,
} = require("../environment/environmentAggregationScheduler");
const {
  startEnergyAggregationScheduler,
  stopEnergyAggregationScheduler,
} = require("../energy/energyAggregationScheduler");
const isapiSubscribeHub = require("../isapi/isapiSubscribeHub");
const isapiTimeSyncScheduler = require("../isapi/isapiTimeSyncScheduler");
const sdkArmingService = require("../ladderSdk/sdkArmingService");
const videoIntercomArmingService = require("../intercom/videoIntercomArmingService");
const { setCachedEffectiveFeatures } = require("./effectiveFeaturesCache");
const {
  startRollCallScheduler,
  stopRollCallScheduler,
} = require("../rollCall/rollCallScheduler");
const lightingSchedule = require("../lighting/lightingScheduleService");
const hvacSchedule = require("../hvac/hvacScheduleService");
const {
  soyalPollerService,
  soyalEventListenerService,
} = require("../accessControl/soyal");
const {
  startAlertDailyRolloverScheduler,
  stopAlertDailyRolloverScheduler,
} = require("../alerts/alertRolloverScheduler");
const externalIntegrationSchedulers = require("../externalIntegration/externalIntegrationSchedulers");
const isupListenService = require("../pda/isupListenService");
const {
  needsAlertPipeline,
  needsIsapiTimeSync,
  needsIsupListen,
} = require("./backgroundScheduleMatrix");

let elevatorArmed = false;
let intercomArmed = false;
let alertRolloverArmed = false;
let isapiTimeSyncArmed = false;
let isupArmed = false;

const reconcileElevatorSdk = async (features) => {
  const licensed = licenseService.hasLicensedFeature(features, "elevator");
  if (!licensed) {
    if (elevatorArmed) {
      sdkArmingService.stop();
      elevatorArmed = false;
    }
    return { armed: false };
  }

  if (!elevatorArmed) {
    try {
      await sdkArmingService.start();
      elevatorArmed = true;
    } catch (error) {
      logger.warn("梯控 SDK 佈防啟動失敗", { error: error?.message || String(error) });
      return { armed: false, failed: true };
    }
  }

  return { armed: true };
};

const reconcileIntercomSdk = async (features) => {
  const licensed = licenseService.hasLicensedFeature(features, "intercom");
  if (!licensed) {
    if (intercomArmed) {
      videoIntercomArmingService.stop();
      intercomArmed = false;
    }
    return { armed: false };
  }

  if (!intercomArmed) {
    try {
      await videoIntercomArmingService.start();
      intercomArmed = true;
    } catch (error) {
      logger.warn("對講主機佈防啟動失敗", { error: error?.message || String(error) });
      return { armed: false, failed: true };
    }
  } else {
    try {
      await videoIntercomArmingService.reconcile();
    } catch (error) {
      logger.warn("對講主機佈防刷新失敗", { error: error?.message || String(error) });
      return { armed: intercomArmed, failed: true };
    }
  }

  return { armed: true };
};

const reconcileAlertRollover = (features, { force = false } = {}) => {
  const want = needsAlertPipeline(features);
  if (!want) {
    if (alertRolloverArmed) {
      stopAlertDailyRolloverScheduler();
      alertRolloverArmed = false;
    }
    return { armed: false };
  }
  if (!alertRolloverArmed || force) {
    stopAlertDailyRolloverScheduler();
    startAlertDailyRolloverScheduler();
  }
  alertRolloverArmed = true;
  return { armed: true };
};

const reconcileIsapiTimeSync = (features, { force = false } = {}) => {
  const want = needsIsapiTimeSync(features);
  if (!want) {
    if (isapiTimeSyncArmed) {
      isapiTimeSyncScheduler.stopScheduler();
      global.__isapiTimeSyncHandle = null;
      isapiTimeSyncArmed = false;
    }
    return { armed: false };
  }
  if (!isapiTimeSyncArmed || force) {
    isapiTimeSyncScheduler.stopScheduler();
    global.__isapiTimeSyncHandle = isapiTimeSyncScheduler.startScheduler();
  }
  isapiTimeSyncArmed = true;
  return { armed: Boolean(global.__isapiTimeSyncHandle) };
};

const reconcileIsupListen = (features) => {
  const want = needsIsupListen(features);
  if (!want) {
    if (isupArmed) {
      isupListenService.stop();
      isupArmed = false;
    }
    return { armed: false };
  }
  if (!isupArmed) {
    const result = isupListenService.start();
    isupArmed = Boolean(result?.started);
  }
  return { armed: isupArmed };
};

/** 首次 start；之後只 reschedule（授權過濾在 loadJobs 內即時讀取） */
const reconcileExternalIntegrationSchedulers = () => {
  if (!global.__externalSyncHandle) {
    global.__externalSyncHandle = externalIntegrationSchedulers.startExternalSync();
  } else {
    global.__externalSyncHandle.reschedule?.();
  }
  if (!global.__recordExportHandle) {
    global.__recordExportHandle = externalIntegrationSchedulers.startRecordExport();
  } else {
    global.__recordExportHandle.reschedule?.();
  }
  return { armed: true };
};

const applyBackgroundServices = async (reason) => {
  const features = await licenseService.getEffectiveLicensedFeatures();
  setCachedEffectiveFeatures(features);

  const desiredTasks = getLicensedMonitoringTasks(features);
  const monitoring = backgroundMonitor.syncMonitoringTasks(desiredTasks);

  const environmentOn = licenseService.hasLicensedFeature(features, "environment");
  if (environmentOn) {
    startEnvironmentAggregationScheduler();
  } else {
    stopEnvironmentAggregationScheduler();
  }

  const energyOn = licenseService.hasLicensedFeature(features, "energy");
  if (energyOn) {
    startEnergyAggregationScheduler();
  } else {
    stopEnergyAggregationScheduler();
  }

  const rollCallOn = licenseService.hasLicensedFeature(features, "roll_call");
  if (rollCallOn) startRollCallScheduler();
  else stopRollCallScheduler();

  const lightingOn = licenseService.hasLicensedFeature(features, "lighting");
  const hvacOn = licenseService.hasLicensedFeature(features, "hvac");
  await Promise.all([
    lightingOn ? lightingSchedule.start() : lightingSchedule.stop(),
    hvacOn ? hvacSchedule.start() : hvacSchedule.stop(),
  ]);

  const isapi = await isapiSubscribeHub.reconcile({ licensedFeatures: features });
  const elevator = await reconcileElevatorSdk(features);
  const intercom = await reconcileIntercomSdk(features);
  let soyal = { armed: false };
  try {
    soyal = await soyalPollerService.reconcile({ licensedFeatures: features });
  } catch (error) {
    soyal.failed = true;
    logger.warn("701 TCP-Link 輪詢 reconcile 失敗", {
      error: error?.message || String(error),
    });
  }
  let soyalEvents = { armed: false };
  try {
    soyalEvents = await soyalEventListenerService.reconcile({
      licensedFeatures: features,
    });
  } catch (error) {
    soyalEvents.failed = true;
    logger.warn("701 LOG_BYPASS listener reconcile 失敗", {
      error: error?.message || String(error),
    });
  }

  const alertRollover = reconcileAlertRollover(features);
  const isapiTimeSync = reconcileIsapiTimeSync(features);
  const isup = reconcileIsupListen(features);
  reconcileExternalIntegrationSchedulers();

  if ([elevator, intercom, soyal, soyalEvents].some((result) => result.failed)) {
    throw new Error("部分授權背景服務套用失敗");
  }

  logger.info("背景服務 reconcile 完成", {
    reason,
    monitoringTaskCount: monitoring.taskCount,
    environment: environmentOn ? "on" : "off",
    energy: energyOn ? "on" : "off",
    rollCall: rollCallOn ? "on" : "off",
    lightingSchedule: lightingOn ? "on" : "off",
    hvacSchedule: hvacOn ? "on" : "off",
    isapi: isapi.profileKeys || [],
    elevator: elevator.armed ? "on" : "off",
    intercom: intercom.armed ? "on" : "off",
    soyal: soyal.armed ? "on" : "off",
    soyalEvents: soyalEvents.armed ? "on" : "off",
    alertRollover: alertRollover.armed ? "on" : "off",
    isapiTimeSync: isapiTimeSync.armed ? "on" : "off",
    isup: isup.armed ? "on" : "off",
  });

  if (monitoring.startedNow && monitoring.taskNames.length > 0) {
    logger.info(
      `背景監控已啟動（固定分層間隔；任務: ${monitoring.taskNames.join("、")}；共 ${monitoring.taskCount} 個）`,
    );
  }

  logger.debug("背景服務 reconcile 詳情", {
    reason,
    features,
    monitoringTaskIds: monitoring.taskIds,
  });

  return {
    features,
    monitoring,
    environment: environmentOn,
    isapi,
    elevator,
    intercom,
    soyal,
    alertRollover,
    isapiTimeSync,
    isup,
  };
};

const RECONCILE_RETRY_MS = 5_000;
let reconcileChain = Promise.resolve();
let requestedRevision = 0;
let runtimeSync = "pending";
let retryTimer = null;
let shuttingDown = false;

const getRuntimeSync = () => runtimeSync;

const reconcileBackgroundServices = ({ reason = "unknown" } = {}) => {
  if (shuttingDown) return Promise.resolve();
  clearTimeout(retryTimer);
  retryTimer = null;
  const revision = ++requestedRevision;
  runtimeSync = "pending";
  const run = reconcileChain.then(async () => {
    if (shuttingDown || revision !== requestedRevision) return;
    try {
      await applyBackgroundServices(reason);
      if (revision === requestedRevision) runtimeSync = "applied";
    } catch (error) {
      logger.warn("授權背景服務套用失敗", { reason, error: error?.message || String(error) });
      if (!shuttingDown && revision === requestedRevision) {
        retryTimer = setTimeout(() => requestBackgroundReconcile("license_retry"), RECONCILE_RETRY_MS);
        retryTimer.unref?.();
      }
      throw error;
    }
  });
  reconcileChain = run.catch(() => {});
  return run;
};

const requestBackgroundReconcile = (reason) => {
  // 工作佇列已記錄失敗與重試，呼叫端只提交最新的期望狀態。
  void reconcileBackgroundServices({ reason }).catch(() => {});
};

const stopLicensedBackgroundServices = async () => {
  shuttingDown = true;
  clearTimeout(retryTimer);
  retryTimer = null;
  await reconcileChain;
  await Promise.all([
    lightingSchedule.stop(),
    hvacSchedule.stop(),
    backgroundMonitor.stopMonitoring(),
    soyalPollerService.stop(),
    soyalEventListenerService.stop(),
  ]);
  stopEnvironmentAggregationScheduler();
  stopEnergyAggregationScheduler();
  stopRollCallScheduler();
  isapiSubscribeHub.stop();
  sdkArmingService.stop();
  elevatorArmed = false;
  videoIntercomArmingService.stop();
  intercomArmed = false;
  stopAlertDailyRolloverScheduler();
  alertRolloverArmed = false;
  isapiTimeSyncScheduler.stopScheduler();
  global.__isapiTimeSyncHandle = null;
  isapiTimeSyncArmed = false;
  isupListenService.stop();
  isupArmed = false;
  global.__externalSyncHandle?.stop?.();
  global.__recordExportHandle?.stop?.();
  global.__externalSyncHandle = null;
  global.__recordExportHandle = null;
  setCachedEffectiveFeatures([]);
};

/** 電梯地點綁定變更後 reconcile 梯控佈防（僅在已授權啟動時） */
const reconcileElevatorArmingAfterLocationChange = async () => {
  if (!elevatorArmed) {
    return { armed: false, skipped: true };
  }
  try {
    const result = await sdkArmingService.reconcile();
    return { armed: true, ...result };
  } catch (error) {
    logger.warn("梯控佈防刷新失敗", {
      error: error?.message || String(error),
    });
    return { armed: true, error: error?.message || String(error) };
  }
};

/** 對講主機設備變更後 reconcile 佈防（僅在已授權啟動時） */
const reconcileIntercomArmingAfterDeviceChange = async () => {
  if (!intercomArmed) {
    return { armed: false, skipped: true };
  }
  try {
    const result = await videoIntercomArmingService.reconcile();
    return { armed: true, ...result };
  } catch (error) {
    logger.warn("對講佈防刷新失敗", {
      error: error?.message || String(error),
    });
    return { armed: true, error: error?.message || String(error) };
  }
};

/** runtime 設定變更時：僅在授權仍允許時重排校時／日界線 */
const refreshAlertRolloverIfLicensed = async () => {
  const features = await licenseService.getEffectiveLicensedFeatures();
  return reconcileAlertRollover(features, { force: true });
};

const refreshIsapiTimeSyncIfLicensed = async () => {
  const features = await licenseService.getEffectiveLicensedFeatures();
  return reconcileIsapiTimeSync(features, { force: true });
};

module.exports = {
  getRuntimeSync,
  requestBackgroundReconcile,
  reconcileBackgroundServices,
  stopLicensedBackgroundServices,
  reconcileElevatorArmingAfterLocationChange,
  reconcileIntercomArmingAfterDeviceChange,
  refreshAlertRolloverIfLicensed,
  refreshIsapiTimeSyncIfLicensed,
};
