/**
 * 依 License 協調背景監控、環境彙總、ISAPI Hub、梯控 SDK。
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

let elevatorArmed = false;
let intercomArmed = false;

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
      logger.warn("梯控 SDK 佈防啟動失敗", {
        error: error?.message || String(error),
      });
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
      logger.warn("對講主機佈防啟動失敗", {
        error: error?.message || String(error),
      });
    }
  } else {
    try {
      await videoIntercomArmingService.reconcile();
    } catch (error) {
      logger.warn("對講主機佈防刷新失敗", {
        error: error?.message || String(error),
      });
    }
  }

  return { armed: true };
};

const reconcileBackgroundServices = async ({
  reason = "unknown",
  licensedFeatures,
} = {}) => {
  const features =
    licensedFeatures ?? (await licenseService.getEffectiveLicensedFeatures());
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
  if (lightingOn) lightingSchedule.start();
  else void lightingSchedule.stop();

  const hvacOn = licenseService.hasLicensedFeature(features, "hvac");
  if (hvacOn) hvacSchedule.start();
  else void hvacSchedule.stop();

  const isapi = await isapiSubscribeHub.reconcile({ licensedFeatures: features });
  const elevator = await reconcileElevatorSdk(features);
  const intercom = await reconcileIntercomSdk(features);
  let soyal = { armed: false };
  try {
    soyal = await soyalPollerService.reconcile({ licensedFeatures: features });
  } catch (error) {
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
    logger.warn("701 LOG_BYPASS listener reconcile 失敗", {
      error: error?.message || String(error),
    });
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
  });

  if (monitoring.startedNow && monitoring.taskNames.length > 0) {
    logger.info(
      `背景監控已啟動（Mode A 自適應排程；任務: ${monitoring.taskNames.join("、")}；共 ${monitoring.taskCount} 個）`,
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
  };
};

const stopLicensedBackgroundServices = async () => {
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

module.exports = {
  reconcileBackgroundServices,
  stopLicensedBackgroundServices,
  reconcileElevatorArmingAfterLocationChange,
  reconcileIntercomArmingAfterDeviceChange,
};
