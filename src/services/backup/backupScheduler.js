/**
 * 備份排程：每日定時歸檔 CSV／xlsx
 */

const { createDailyLocalScheduler } = require("../../utils/dailyLocalScheduler");
const { getModuleDisplayNameByCode } = require("../../access/catalog");
const backupService = require("./backupService");
const { getBackupConfig } = require("./backupConfig");
const alertService = require("../alerts/alertService");
const peopleCountingSyncService = require("../peopleCounting/peopleCountingSyncService");
const vehicleAccessSyncService = require("../vehicleAccess/vehicleAccessSyncService");
const environmentReadingsService = require("../environment/environmentReadingsService");
const environmentAggregationService = require("../environment/environmentAggregationService");
const runtimeConfigService = require("../platform/runtimeConfigService");
const effectiveFeaturesCache = require("../license/effectiveFeaturesCache");
const {
  transformAlertsToReportFormat,
  transformEnvironmentReadingsToReportFormat,
  transformEnergyReadingsToReportFormat,
  transformOperationalEventsToReportFormat,
  transformLadderSdkEventsToReportFormat,
} = require("./simpleReportFormats");
const {
  transformPeopleCountingToReportFormat,
  collectAccessEmployeeNos,
  transformIsapiAccessEventsToReportFormat,
  transformIsapiFaceContrastEventsToReportFormat,
  transformIsapiPeopleCountingToReportFormat,
} = require("./peopleCountingReportFormat");
const {
  transformVehicleAccessToReportFormat,
} = require("./vehicleAccessReportFormat");
const {
  loadPeopleCountingBackupContext,
  loadPersonsByEmployeeNos,
} = require("./loadPeopleCountingBackupContext");
const {
  loadNormalizedStatLabelsForSystemType,
} = require("../entryExit/statLabels");
const energyReadingsService = require("../energy/energyReadingsService");
const logger = require("../../utils/logger");
const {
  peopleCounting: yscpPeopleFeature,
  vehicleAccess: yscpVehicleFeature,
} = require("../../utils/yscpSystemFeature");

const backupLogger = logger.createLogger("backupScheduler");

let isBackupRunning = false;
let schedulerHandle = null;

async function runOptionalSync(label, syncFns) {
  for (const fn of syncFns) {
    try {
      await fn();
    } catch (error) {
      backupLogger.warn(`${label}同步略過，繼續歸檔`, {
        error: error?.message || String(error),
        module: "backupScheduler",
      });
    }
  }
}

async function runBackupJob(label, job) {
  try {
    return await job();
  } catch (error) {
    backupLogger.error(`${label}歸檔失敗`, {
      error: error?.message || String(error),
      module: "backupScheduler",
    });
    return { error: error.message };
  }
}

async function runBackup() {
  const retention = backupService.getRetentionContext();
  const archive = (options) => backupService.archivePendingDays(options, retention);
  const { onlineRetentionDays } = retention;

  try {
    try {
      await environmentAggregationService.computeAndSaveDayAndMonth();
    } catch (error) {
      backupLogger.warn("彙總寫入 day/month 略過", {
        error: error?.message || String(error),
        module: "backupScheduler",
      });
    }

    const envResult = await runBackupJob("環境讀數", () => archive({
      tableName: "environment_readings",
      loadRows: environmentReadingsService.getReadingsForBackup,
      dateField: "recorded_at",
      category: "environmentReadings",
      csvTransform: transformEnvironmentReadingsToReportFormat,
    }));

    const alertResult = await runBackupJob("警報", () => archive({
      tableName: "alerts",
      loadRows: alertService.getResolvedAlertsForBackup,
      dateField: "updated_at",
      category: "alerts",
      csvTransform: transformAlertsToReportFormat,
    }));

    const peopleModuleLabel =
      getModuleDisplayNameByCode("system.people_counting") ?? "門禁管理";

    const peopleStatLabelsList =
      await loadNormalizedStatLabelsForSystemType("people_counting");
    const peopleReportOpts = { statLabelsList: peopleStatLabelsList };

    let peopleYscpResult = { skipped: true };
    if (yscpPeopleFeature.isEnabled()) {
      await runOptionalSync(`${peopleModuleLabel}（YSCP）`, [
        () => peopleCountingSyncService.syncYesterday(),
        () => peopleCountingSyncService.syncDayAgo(onlineRetentionDays + 1),
      ]);
      peopleYscpResult = await runBackupJob(`${peopleModuleLabel}（YSCP）`, () => {
        let directionMapPromise;
        return archive({
          tableName: "people_counting_logs",
          loadRows: backupService.getPeopleCountingForBackup,
          dateField: "swip_card_rev_time",
          category: "peopleCounting",
          csvTransform: async (rows) => {
            const physicalIds = [...new Set(rows.map((row) => row.physical_id).filter(Boolean))];
            directionMapPromise ??= peopleCountingSyncService.getPhysicalIdToDirectionMap();
            const [doorNameMap, directionMap] = await Promise.all([
              peopleCountingSyncService.getDoorNamesByPhysicalIds(physicalIds),
              directionMapPromise,
            ]);
            return transformPeopleCountingToReportFormat(
              rows,
              doorNameMap,
              directionMap,
              peopleReportOpts,
            );
          },
        });
      });
    }

    const peopleCountingCtx = await loadPeopleCountingBackupContext();

    const peopleAccessIsapiResult = await runBackupJob(
      `${peopleModuleLabel}門禁（ISAPI）`,
      () =>
        archive({
          tableName: "isapi_access_events",
          loadRows: backupService.getIsapiAccessEventsForBackup,
          dateField: "event_time",
          category: "peopleCounting",
          csvTransform: async (dayRows) => {
            const personByEmployeeNo = await loadPersonsByEmployeeNos(collectAccessEmployeeNos(dayRows));
            return transformIsapiAccessEventsToReportFormat(dayRows, {
              accessByDeviceId: peopleCountingCtx.accessByDeviceId,
              personByEmployeeNo,
              ...peopleReportOpts,
            });
          },
          attachmentSubdir: "people_counting/attachments",
          attachmentNamePrefix: "access_",
        }),
    );

    const peopleCameraIsapiResult = await runBackupJob(
      `${peopleModuleLabel}攝影機（ISAPI）`,
      () =>
        archive({
          tableName: "isapi_people_counting_events",
          loadRows: backupService.getIsapiPeopleCountingEventsForBackup,
          dateField: "event_time",
          category: "peopleCounting",
          csvTransform: (dayRows) =>
            transformIsapiPeopleCountingToReportFormat(
              dayRows,
              peopleReportOpts,
            ),
        }),
    );

    const peopleFaceContrastIsapiResult = await runBackupJob(
      `${peopleModuleLabel}人臉比對（ISAPI）`,
      () =>
        archive({
          tableName: "isapi_face_contrast_events",
          loadRows: backupService.getIsapiFaceContrastEventsForBackup,
          dateField: "event_time",
          category: "peopleCounting",
          csvTransform: async (dayRows) => {
            const employeeNos = dayRows.map((row) => String(row.employee_no ?? "").trim()).filter(Boolean);
            const personByEmployeeNo = await loadPersonsByEmployeeNos(employeeNos);
            return transformIsapiFaceContrastEventsToReportFormat(dayRows, {
              faceByDeviceId: peopleCountingCtx.faceByDeviceId,
              personByEmployeeNo,
              ...peopleReportOpts,
            });
          },
          attachmentSubdir: "people_counting/attachments",
          attachmentNamePrefix: "face_",
        }),
    );

    const vehicleStatLabelsList =
      await loadNormalizedStatLabelsForSystemType("vehicle_access");
    const vehicleReportOpts = { statLabelsList: vehicleStatLabelsList };

    let vehicleYscpResult = { skipped: true };
    if (yscpVehicleFeature.isEnabled()) {
      await runOptionalSync("車輛進出（YSCP）", [
        () => vehicleAccessSyncService.syncYesterday(),
        () => vehicleAccessSyncService.syncDayAgo(onlineRetentionDays + 1),
      ]);

      vehicleYscpResult = await runBackupJob("車輛進出（YSCP）", () =>
        archive({
          tableName: "vehicle_passageway_logs",
          loadRows: (end, start) => backupService.getVehiclePassagewayForBackup(end, "yscp", start),
          dateField: "trigger_time",
          category: "vehicleAccess",
          csvTransform: (dayRows) =>
            transformVehicleAccessToReportFormat(dayRows, vehicleReportOpts),
        }),
      );
    }

    const vehicleIsapiResult = await runBackupJob("車輛進出（ISAPI）", () =>
      archive({
        tableName: "vehicle_passageway_logs_isapi",
        loadRows: (end, start) => backupService.getVehiclePassagewayForBackup(end, "isapi_camera", start),
        dateField: "trigger_time",
        category: "vehicleAccess",
        csvTransform: (dayRows) =>
          transformVehicleAccessToReportFormat(dayRows, vehicleReportOpts),
        attachmentSubdir: "vehicle_access/attachments",
        attachmentNamePrefix: "vehicle_",
      }),
    );

    let ladderResult = { skipped: true };
    if (effectiveFeaturesCache.hasCachedLicensedFeature("elevator")) {

      ladderResult = await runBackupJob("梯控（SDK）", () =>
        archive({
          tableName: "ladder_sdk_events",
          loadRows: backupService.getLadderSdkEventsForBackup,
          dateField: "event_time",
          category: "elevator",
          csvTransform: transformLadderSdkEventsToReportFormat,
        }),
      );
    }

    let energyResult = { skipped: true };
    if (effectiveFeaturesCache.hasCachedLicensedFeature("energy")) {

      energyResult = await runBackupJob("能源讀數", () =>
        archive({
          tableName: "energy_readings",
          loadRows: energyReadingsService.getReadingsForBackup,
          dateField: "recorded_at",
          category: "energyReadings",
          csvTransform: transformEnergyReadingsToReportFormat,
        }),
      );
    }

    const operationalResult = await runBackupJob("營運事件", () =>
      archive({
        tableName: "operational_events",
        loadRows: backupService.getOperationalEventsForBackup,
        dateField: "created_at",
        category: "operationalEvents",
        csvTransform: transformOperationalEventsToReportFormat,
      }),
    );

    const results = {
      environment_readings: envResult,
      alerts: alertResult,
      people_counting_logs: peopleYscpResult,
      isapi_access_events: peopleAccessIsapiResult,
      isapi_people_counting_events: peopleCameraIsapiResult,
      isapi_face_contrast_events: peopleFaceContrastIsapiResult,
      vehicle_passageway_logs: vehicleYscpResult,
      vehicle_passageway_logs_isapi: vehicleIsapiResult,
      ladder_sdk_events: ladderResult,
      energy_readings: energyResult,
      operational_events: operationalResult,
    };

    const backed = Object.values(results).reduce((total, result) => total + (result?.count || 0), 0);
    const backupMeta = {
      totalBacked: backed,
      module: "backupScheduler",
    };
    const failedTables = Object.entries(results)
      .filter(([, result]) => result?.success === false || result?.error)
      .map(([tableName]) => tableName);
    if (failedTables.length > 0) {
      backupLogger.warn("備份有部分未完成", { ...backupMeta, failedTables });
    } else if (backed === 0) {
      backupLogger.debug("備份完成（無資料異動）", backupMeta);
    } else {
      backupLogger.info("備份完成", backupMeta);
    }

    return results;
  } catch (error) {
    backupLogger.error("備份失敗", {
      error: error?.message || String(error),
      module: "backupScheduler",
    });
    throw error;
  }
}

async function runBackupOnce() {
  if (isBackupRunning) {
    backupLogger.warn("備份執行中，略過重複觸發", {
      module: "backupScheduler",
    });
    return null;
  }

  isBackupRunning = true;
  try {
    return await runBackup();
  } finally {
    isBackupRunning = false;
  }
}

function startScheduler() {
  const { retention, scheduler } = getBackupConfig();
  const alerts = runtimeConfigService.getAlerts();

  if (schedulerHandle?.stop) {
    schedulerHandle.stop();
    schedulerHandle = null;
  }

  const core = createDailyLocalScheduler({
    name: "backup",
    getSchedule: () => {
      const liveAlerts = runtimeConfigService.getAlerts();
      const { scheduler: liveScheduler } = getBackupConfig();
      return {
        enabled: true,
        timezone: liveAlerts.dailyRolloverTimezone,
        hour: liveScheduler.dailyLocalHour,
        minute: liveScheduler.dailyLocalMinute,
      };
    },
    runJob: () => runBackupOnce(),
    runOnStart: true,
  });

  schedulerHandle = core.startScheduler();

  backupLogger.info("備份排程已啟動", {
    dailyLocalTime: `${String(scheduler.dailyLocalHour).padStart(2, "0")}:${String(scheduler.dailyLocalMinute).padStart(2, "0")}`,
    timezone: alerts.dailyRolloverTimezone,
    archiveAfterDays: retention.archiveAfterDays,
    onlineRetentionDays: retention.onlineRetentionDays,
    module: "backupScheduler",
  });

  return schedulerHandle;
}

module.exports = {
  runBackup,
  runBackupOnce,
  startScheduler,
};
