const { createDailyLocalScheduler } = require("../../utils/dailyLocalScheduler");
const runtimeConfigService = require("../platform/runtimeConfigService");
const isapiTimeSyncService = require("./isapiTimeSyncService");

const schedulerCore = createDailyLocalScheduler({
  name: "isapiTimeSync",
  getSchedule: () => {
    const cfg = runtimeConfigService.getIsapiTimeSync();
    return {
      enabled: cfg.enabled,
      timezone: cfg.timezone,
      hour: cfg.scheduler.dailyLocalHour,
      minute: cfg.scheduler.dailyLocalMinute,
    };
  },
  runJob: () => isapiTimeSyncService.syncAllIsapiDevices(),
  runOnStart: false,
});

let schedulerHandle = null;

function startScheduler() {
  if (!runtimeConfigService.getIsapiTimeSync().enabled) {
    stopScheduler();
    return null;
  }
  if (schedulerHandle?.stop) {
    schedulerHandle.stop();
  }
  schedulerHandle = schedulerCore.startScheduler();
  return schedulerHandle;
}

function stopScheduler() {
  if (schedulerHandle?.stop) {
    schedulerHandle.stop();
    schedulerHandle = null;
  }
}

module.exports = {
  startScheduler,
  stopScheduler,
};
