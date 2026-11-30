/**
 * 能源彙總排程（由 licenseRuntimeService 依 energy 授權啟停）
 * 營運日界：Asia/Taipei
 */
const logger = require("../../utils/logger").createLogger(
  "energyAggregationScheduler",
);
const energyAggregationService = require("./energyAggregationService");
const { createDailyLocalScheduler } = require("../../utils/dailyLocalScheduler");
const { ENERGY_TZ, startOfOperaHour } = require("../../utils/energyTime");

let hourAggTimeoutId = null;
let partialHourAggIntervalId = null;
let dayScheduler = null;
let started = false;

const msUntilNextOperaHourPlus = (offsetMs = 5_000, now = new Date()) => {
  const next = new Date(startOfOperaHour(now).getTime() + 3600_000 + offsetMs);
  return Math.max(1_000, next.getTime() - now.getTime());
};

const scheduleHourAligned = (fn) => {
  const run = async () => {
    try {
      await fn();
    } catch (err) {
      logger.warn("能源彙總 hour 失敗", { error: err?.message || err });
    } finally {
      hourAggTimeoutId = setTimeout(() => void run(), msUntilNextOperaHourPlus());
    }
  };
  hourAggTimeoutId = setTimeout(() => void run(), msUntilNextOperaHourPlus());
};

const startEnergyAggregationScheduler = () => {
  if (started) {
    return { started: true, alreadyRunning: true };
  }
  started = true;

  // 啟動只跑一次 rebuild（含今日 hour＋近 7 天／本月），避免重複寫桶
  setImmediate(() =>
    energyAggregationService
      .rebuildAggregates()
      .catch((err) =>
        logger.warn("能源彙總重建（本月+7天）失敗", { error: err.message }),
      ),
  );

  scheduleHourAligned(() => energyAggregationService.computeAndSaveHour());

  partialHourAggIntervalId = setInterval(
    () =>
      energyAggregationService
        .upsertPartialCurrentHour()
        .catch((err) =>
          logger.warn("能源彙總 partial hour 失敗", { error: err.message }),
        ),
    15 * 60 * 1000,
  );

  const dayFactory = createDailyLocalScheduler({
    name: "energy-day-agg",
    getSchedule: () => ({
      enabled: true,
      timezone: ENERGY_TZ,
      hour: 0,
      minute: 5,
    }),
    runJob: async () => {
      await energyAggregationService.computeAndSaveDay();
    },
    runOnStart: false,
  });
  dayScheduler = dayFactory.startScheduler();

  logger.info("能源彙總排程已啟用（Asia/Taipei）");
  return { started: true, alreadyRunning: false };
};

const stopEnergyAggregationScheduler = () => {
  if (hourAggTimeoutId) clearTimeout(hourAggTimeoutId);
  if (partialHourAggIntervalId) clearInterval(partialHourAggIntervalId);
  if (dayScheduler) {
    dayScheduler.stop();
    dayScheduler = null;
  }
  hourAggTimeoutId = null;
  partialHourAggIntervalId = null;
  started = false;
  return { stopped: true };
};

module.exports = {
  startEnergyAggregationScheduler,
  stopEnergyAggregationScheduler,
};
