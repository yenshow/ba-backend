/**
 * 一般卡 → 701ClientSQL 匯入檔（UserAddress,CardId,Name）
 */

const db = require("../../../database/db");
const C = require("../../../utils/apiErrorCodes");
const { throwApiError } = require("../../../utils/apiErrors");
const personnelService = require("../../personnel/personnelService");
const {
  resolveAccessControlCards,
} = require("../../../utils/accessControlCardsUtils");
const { toApiSoyalBindings } = require("./soyalMappingUtils");
const { allocateUserAddress } = require("./soyalPersonMappingService");

/**
 * @param {number} locationId
 * @returns {Promise<{ csv: string, rows: object[], deviceId: number }>}
 */
const buildEmployeeCardImportForLocation = async (locationId) => {
  const locId = Number(locationId);
  if (!Number.isFinite(locId) || locId <= 0) {
    throwApiError(C.VALIDATION_REQUIRED, "地點 ID 無效");
  }
  const systems = await db.query(
    `SELECT system_config FROM active_location_systems
     WHERE location_id = ? AND system_type = 'people_counting' LIMIT 1`,
    [locId],
  );
  const cfg = systems?.[0]?.system_config || {};
  const dataSource = String(cfg.data_source || cfg.dataSource || "").trim();
  if (dataSource !== "soyal") {
    throwApiError(C.BAD_REQUEST, "僅 dataSource=soyal 地點可匯出 701 一般卡");
  }
  const soyal = toApiSoyalBindings(cfg);
  const deviceId = soyal.entrySoyalDeviceId ?? soyal.exitSoyalDeviceId;
  if (!deviceId) {
    throwApiError(C.BAD_REQUEST, "地點尚未綁定 701 主機");
  }

  const persons =
    await personnelService.getPersonsWithAccessByLocationId(locId);
  const rows = [];
  await db.transaction(async (query) => {
    for (const person of persons || []) {
      const personCfg =
        person.config && typeof person.config === "object" ? person.config : {};
      const ac =
        personCfg.access_control && typeof personCfg.access_control === "object"
          ? personCfg.access_control
          : person.access_control && typeof person.access_control === "object"
            ? person.access_control
            : {};
      const cards = resolveAccessControlCards(ac);
      const cardNo = cards[0]?.cardNo;
      if (!cardNo) continue;
      const userAddress = await allocateUserAddress(
        query,
        deviceId,
        Number(person.id),
      );
      const name = String(person.full_name || person.employee_no || "").trim();
      rows.push({
        userAddress,
        cardId: cardNo,
        name: name || `Person-${person.id}`,
        personId: Number(person.id),
        employeeNo:
          person.employee_no != null ? String(person.employee_no).trim() : "",
      });
    }
  });

  const lines = rows.map(
    (r) => `${r.userAddress},${r.cardId},${r.name.replace(/[\r\n,]/g, " ")}`,
  );
  const csv = `\uFEFF${lines.join("\r\n")}${lines.length ? "\r\n" : ""}`;
  return {
    csv,
    rows,
    deviceId: Number(deviceId),
    columns: ["UserAddress", "CardId", "Name"],
  };
};

module.exports = {
  buildEmployeeCardImportForLocation,
};
