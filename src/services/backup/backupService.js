/**
 * 備份服務：原始資料保留於 DB，報表按日歸檔
 * 人流／車輛三區塊報表寫 xlsx（雙工作表）；其餘仍為 CSV
 */

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("node:crypto");
const AdmZip = require("adm-zip");
const ExcelJS = require("exceljs");
const { DateTime } = require("luxon");
const db = require("../../database/db");
const { getBackupConfig } = require("./backupConfig");
const logger = require("../../utils/logger");
const {
  getRetentionCutoffs,
  groupRowsByDayKey,
  buildDayCsvFilename,
  buildDayXlsxFilename,
} = require("./backupDayUtils");
const {
  copyPicturesForRows,
} = require("./backupEventAttachments");

const backupLogger = logger.createLogger("backupService");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const VALIDATION_CACHE_LIMIT = 8_192;
const ARCHIVE_BATCH_DAYS = 7;
const verifiedFiles = new Map();

// --- 三區塊報表 → xlsx 雙工作表 ---

const sanitizeSheetName = (name) => {
  const raw = String(name || "明細").trim() || "明細";
  return raw.replace(/[\\/*?:\[\]]/g, "_").slice(0, 31);
};

const appendStackedSections = (sheet, sections, opts = {}) => {
  const includeSectionTitles = opts.includeSectionTitles !== false;
  let rowIdx = 1;
  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i];
    if (!section) continue;
    if (i > 0) rowIdx += 1;
    const { title, headers = [], rows = [] } = section;
    if (includeSectionTitles && title) {
      const titleRow = sheet.getRow(rowIdx);
      titleRow.getCell(1).value = title;
      titleRow.font = { bold: true };
      rowIdx += 1;
    }
    const headerRow = sheet.getRow(rowIdx);
    headers.forEach((header, col) => {
      headerRow.getCell(col + 1).value = header;
    });
    headerRow.font = { bold: true };
    rowIdx += 1;
    for (const row of rows) {
      const dataRow = sheet.getRow(rowIdx);
      headers.forEach((header, col) => {
        const v = row?.[header];
        dataRow.getCell(col + 1).value = v == null ? "" : String(v);
      });
      rowIdx += 1;
    }
  }
};

async function writeReportSectionsXlsx(filepath, sections) {
  const list = Array.isArray(sections) ? sections : [];
  const workbook = new ExcelJS.Workbook();
  const statsSheet = workbook.addWorksheet("統計");
  appendStackedSections(statsSheet, list.slice(0, 2), {
    includeSectionTitles: true,
  });
  const detailSection = list[2];
  if (detailSection) {
    const detailSheet = workbook.addWorksheet(
      sanitizeSheetName(detailSection.title || "明細"),
    );
    appendStackedSections(detailSheet, [detailSection], {
      includeSectionTitles: false,
    });
  }
  await workbook.xlsx.writeFile(filepath);
}

// --- CSV 匯出 ---

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '""';
  if (typeof value === "object") {
    return `"${JSON.stringify(value).replace(/"/g, '""')}"`;
  }
  return `"${String(value).replace(/"/g, '""').replace(/,/g, ";")}"`;
}

function rowsToCsvContent(rows) {
  const headers = Object.keys(rows[0]);
  const BOM = "\uFEFF";
  let csvContent = BOM + headers.join(",") + "\n";
  for (const row of rows) {
    const values = headers.map((header) => escapeCsvCell(row[header]));
    csvContent += values.join(",") + "\n";
  }
  return csvContent;
}

function dayBackupCandidatePaths(outputDir, tableName, dayKey) {
  return [
    path.join(outputDir, buildDayXlsxFilename(tableName, dayKey)),
    path.join(outputDir, buildDayCsvFilename(tableName, dayKey)),
  ];
}

function hasValidDayBackup(outputDir, tableName, dayKey, filenames) {
  return dayBackupCandidatePaths(outputDir, tableName, dayKey).some((filepath) =>
    (!filenames || filenames.has(path.basename(filepath))) && validateBackup(filepath, verifiedFiles),
  );
}

async function exportRowsToDayCsv(tableName, csvData, outputDir, dayKey) {
  const isWorkbook = Array.isArray(csvData?.sections);
  if (!isWorkbook && !csvData?.length) return null;
  await fs.promises.mkdir(outputDir, { recursive: true });
  const filename = isWorkbook
    ? buildDayXlsxFilename(tableName, dayKey)
    : buildDayCsvFilename(tableName, dayKey);
  const filepath = path.join(outputDir, filename);
  const tempPath = path.join(outputDir, `.${randomUUID()}-${filename}`);
  try {
    if (isWorkbook) {
      await writeReportSectionsXlsx(tempPath, csvData.sections);
    } else {
      await fs.promises.writeFile(tempPath, rowsToCsvContent(csvData), "utf8");
    }
    if (!validateBackup(tempPath)) throw new Error("歸檔內容驗證失敗");
    await fs.promises.rename(tempPath, filepath);
    return filepath;
  } finally {
    await fs.promises.unlink(tempPath).catch((error) => {
      if (error.code !== "ENOENT") {
        backupLogger.warn("歸檔暫存檔清理失敗", { tempPath, error: error.message });
      }
    });
  }
}

function getCategoryDir(category) {
  const { directories } = getBackupConfig();
  return directories[category] || directories.root;
}

function validateBackup(filepath, cache) {
  try {
    if (!filepath) return false;
    const stat = fs.statSync(filepath);
    if (!stat.isFile()) return false;
    const version = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (cache?.get(filepath) === version) return true;
    let valid = false;
    if (filepath.endsWith(".xlsx")) {
      const workbook = new AdmZip(filepath);
      valid = Boolean(workbook.getEntry("xl/workbook.xml")) && workbook.test();
    } else if (filepath.endsWith(".csv")) {
      const content = fs.readFileSync(filepath, "utf8");
      const headerEnd = content.indexOf("\n");
      valid = headerEnd > 0 && content.length > headerEnd + 1 && content.endsWith("\n");
    }
    if (valid && cache) {
      cache.set(filepath, version);
      if (cache.size > VALIDATION_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    }
    return valid;
  } catch {
    return false;
  }
}

function getRetentionContext() {
  return getRetentionCutoffs(getBackupConfig().retention);
}

async function archiveTableByDay(options, retention = getRetentionContext()) {
  const {
    tableName,
    rows,
    dateField,
    category = "default",
    csvTransform = null,
    attachmentSubdir = null,
    attachmentNamePrefix = "",
    picturePathField = "picture_path",
  } = options;

  const { archiveBeforeDate, timezone } = retention;
  const outputDir = getCategoryDir(category);
  const archiveRows = (rows || []).filter(
    (r) => r?.[dateField] && new Date(r[dateField]) < archiveBeforeDate,
  );

  let exportedCount = 0;
  const files = [];
  const failedDays = [];
  const byDay = groupRowsByDayKey(archiveRows, dateField, timezone);

  for (const [dayKey, dayRows] of byDay.entries()) {
    if (hasValidDayBackup(outputDir, tableName, dayKey)) {
      continue;
    }

    try {
      let transformInput = dayRows;
      if (attachmentSubdir) {
        const backupPathMap = copyPicturesForRows(
          dayRows, attachmentSubdir, picturePathField, attachmentNamePrefix,
        );
        transformInput = dayRows.map((row) => {
          const backupPath = backupPathMap.get(row?.[picturePathField]);
          return backupPath ? { ...row, backup_picture_path: backupPath } : row;
        });
      }
      const csvData = csvTransform ? await csvTransform(transformInput) : transformInput;
      const written = await exportRowsToDayCsv(
        tableName,
        csvData,
        outputDir,
        dayKey,
      );
      if (written) {
        exportedCount += dayRows.length;
        files.push(written);
      }
    } catch (error) {
      failedDays.push(dayKey);
      backupLogger.warn("按日歸檔失敗", {
        tableName,
        dayKey,
        error: error?.message || String(error),
        module: "backupService",
      });
    }
  }

  return {
    tableName,
    count: exportedCount,
    files: { csv: files },
    success: failedDays.length === 0,
    failedDays,
  };
}

async function archivePendingDays({ loadRows, ...options }, retention = getRetentionContext()) {
  const { archiveStartDate, archiveBeforeDate, timezone } = retention;
  const { tableName, category = "default" } = options;
  const outputDir = getCategoryDir(category);
  const filenames = new Set(await fs.promises.readdir(outputDir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  }));
  const result = { tableName, count: 0, files: { csv: [] }, success: true, failedDays: [] };
  const pendingDays = [];
  let day = DateTime.fromJSDate(archiveStartDate, { zone: timezone });
  const archiveRange = async (end) => {
    if (!pendingDays.length) return;
    const days = pendingDays.splice(0);
    let rows;
    try {
      rows = await loadRows(end.toJSDate(), days[0].toJSDate());
    } catch (error) {
      const failedDays = days.map((date) => date.toISODate());
      result.failedDays.push(...failedDays);
      backupLogger.warn("歸檔來源查詢失敗", { tableName, failedDays, error: error?.message || String(error) });
      return;
    }
    const exported = await archiveTableByDay({ ...options, rows }, retention);
    result.count += exported.count;
    result.files.csv.push(...exported.files.csv);
    result.failedDays.push(...exported.failedDays);
  };
  while (day.toMillis() < archiveBeforeDate.getTime()) {
    if (hasValidDayBackup(outputDir, tableName, day.toISODate(), filenames)) {
      await archiveRange(day);
    } else {
      pendingDays.push(day);
    }
    day = day.plus({ days: 1 });
    if (pendingDays.length === ARCHIVE_BATCH_DAYS) await archiveRange(day);
  }
  await archiveRange(day);
  result.success = result.failedDays.length === 0;
  return result;
}

async function getPeopleCountingForBackup(beforeDate, startDate = "-infinity") {
  const rows = await db.query(
    `SELECT 
       p.*,
       l.name as location_name,
       z.name as zone_name
     FROM people_counting_logs p
     LEFT JOIN locations l ON p.location_id = l.id
     LEFT JOIN zones z ON l.zone_id = z.id
     WHERE p.swip_card_rev_time < $1 AND p.swip_card_rev_time >= $2
     ORDER BY p.swip_card_rev_time ASC`,
    [beforeDate, startDate],
  );
  return rows || [];
}

async function getIsapiAccessEventsForBackup(beforeDate, startDate = "-infinity") {
  const rows = await db.query(
    `SELECT id, device_id, device_ip, event_time, event_type, payload, file_count, picture_path
     FROM isapi_access_events
     WHERE event_time < $1 AND event_time >= $2
     ORDER BY event_time ASC`,
    [beforeDate, startDate],
  );
  return rows || [];
}

async function getIsapiFaceContrastEventsForBackup(beforeDate, startDate = "-infinity") {
  const rows = await db.query(
    `SELECT
       e.id,
       e.location_id,
       e.device_id,
       e.device_ip,
       e.channel_id,
       e.event_time,
       e.event_type,
       e.similarity,
       e.employee_no,
       e.person_name,
       e.pid,
       e.certificate_number,
       e.matched,
       e.payload,
       e.picture_path,
       l.name AS location_name,
       z.name AS zone_name
     FROM isapi_face_contrast_events e
     LEFT JOIN locations l ON e.location_id = l.id
     LEFT JOIN zones z ON l.zone_id = z.id
     WHERE e.event_time < $1 AND e.event_time >= $2
     ORDER BY e.event_time ASC`,
    [beforeDate, startDate],
  );
  return rows || [];
}

async function getIsapiPeopleCountingEventsForBackup(beforeDate, startDate = "-infinity") {
  const rows = await db.query(
    `SELECT
       e.id,
       e.location_id,
       e.device_id,
       e.region_name,
       e.event_time,
       e.enter,
       e."exit",
       e.enter_delta,
       e.exit_delta,
       l.name AS location_name,
       z.name AS zone_name
     FROM isapi_people_counting_events e
     LEFT JOIN locations l ON e.location_id = l.id
     LEFT JOIN zones z ON l.zone_id = z.id
     WHERE e.event_time < $1 AND e.event_time >= $2
     ORDER BY e.event_time ASC`,
    [beforeDate, startDate],
  );
  return rows || [];
}

async function getVehiclePassagewayForBackup(beforeDate, dataSource = "yscp", startDate = "-infinity") {
  const isIsapi = dataSource === "isapi_camera";
  const rows = await db.query(
    `SELECT 
       trigger_time, lane_id, lane_name, license_plate, owner_name,
       allow_result, lane_type, vehicle_list_id, vehicle_list_name,
       zone_name, location_name, location_id, data_source,
       device_id, anpr_line, picture_path
     FROM vehicle_passageway_logs
     WHERE trigger_time < $1 AND trigger_time >= $2
       AND ${
         isIsapi
           ? "data_source = 'isapi_camera'"
           : "COALESCE(data_source, 'yscp') = 'yscp'"
       }
     ORDER BY trigger_time ASC`,
    [beforeDate, startDate],
  );
  return rows || [];
}

async function getLadderSdkEventsForBackup(beforeDate, startDate = "-infinity") {
  const rows = await db.query(
    `SELECT e.*,
            d.name AS device_name,
            p.employee_no,
            p.full_name AS person_name
     FROM ladder_sdk_events e
     LEFT JOIN devices d ON d.id = e.device_id
     LEFT JOIN person_ladder_cards plc ON plc.card_no = e.card_no
     LEFT JOIN persons p ON p.id = plc.person_id
     WHERE e.event_time < $1 AND e.event_time >= $2
     ORDER BY e.event_time ASC`,
    [beforeDate, startDate],
  );
  return rows || [];
}

async function getOperationalEventsForBackup(beforeDate, startDate = "-infinity") {
  const rows = await db.query(
    `SELECT e.*,
            d.name AS device_name,
            l.name AS location_name,
            z.name AS zone_name,
            u.username AS actor_username
     FROM operational_events e
     LEFT JOIN devices d ON d.id = e.device_id
     LEFT JOIN locations l ON l.id = e.location_id
     LEFT JOIN zones z ON z.id = l.zone_id
     LEFT JOIN users u ON u.id = e.actor_user_id
     WHERE e.created_at < $1 AND e.created_at >= $2
     ORDER BY e.created_at ASC`,
    [beforeDate, startDate],
  );
  return rows || [];
}

module.exports = {
  archiveTableByDay,
  archivePendingDays,
  validateBackup,
  getRetentionContext,
  getPeopleCountingForBackup,
  getIsapiAccessEventsForBackup,
  getIsapiFaceContrastEventsForBackup,
  getIsapiPeopleCountingEventsForBackup,
  getVehiclePassagewayForBackup,
  getLadderSdkEventsForBackup,
  getOperationalEventsForBackup,
};
