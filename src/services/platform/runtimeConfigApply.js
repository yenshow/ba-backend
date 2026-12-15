/**
 * 將 runtime 設定變更套用至連線池與背景排程（由 server 啟動時註冊）
 */

const runtimeConfigService = require("./runtimeConfigService");
const yscpRuntimeService = require("../yscp/yscpRuntimeService");
const backupScheduler = require("../backup/backupScheduler");
const licenseRuntimeService = require("../license/licenseRuntimeService");
const logger = require("../../utils/logger");

const applyLogger = logger.createLogger("runtimeConfigApply");

async function bootstrapRuntimeInfrastructure() {
  runtimeConfigService.registerApplyHooks({
    onAlertsChange: async () => {
      const result = await licenseRuntimeService.refreshAlertRolloverIfLicensed();
      applyLogger.info(
        result.armed
          ? "警報日界線排程已依新設定重排"
          : "警報日界線排程未啟用（未授權警報相關功能）",
      );
    },
    onBackupChange: async () => {
      global.__backupSchedulerHandle?.stop?.();
      global.__backupSchedulerHandle = backupScheduler.startScheduler();
      applyLogger.info("備份排程已依新設定重啟");
    },
    onIsapiTimeSyncChange: async () => {
      const result = await licenseRuntimeService.refreshIsapiTimeSyncIfLicensed();
      applyLogger.info(
        result.armed
          ? "ISAPI 校時排程已依新設定重啟"
          : "ISAPI 校時排程未啟用（未授權或 runtime 關閉）",
      );
    },
  });

  await runtimeConfigService.init();
  await yscpRuntimeService.start();
}

module.exports = { bootstrapRuntimeInfrastructure };
