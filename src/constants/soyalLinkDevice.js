/** 701ServerSQL／SOYAL TCP-Link 設備分類（type_code=access_control） */
const SOYAL_LINK_CATEGORY = "soyal_701";

const isSoyalLinkCategory = (categoryCode) =>
  String(categoryCode || "")
    .trim()
    .toLowerCase() === SOYAL_LINK_CATEGORY;

/**
 * @param {{ config?: object, model_category_code?: string, category_code?: string } | null} device
 */
const isSoyalLinkDevice = (device) => {
  if (!device) return false;
  const cfg = device.config && typeof device.config === "object" ? device.config : {};
  if (cfg.is_soyal_link === true) return true;
  return isSoyalLinkCategory(
    device.model_category_code || device.category_code,
  );
};

module.exports = {
  SOYAL_LINK_CATEGORY,
  isSoyalLinkCategory,
  isSoyalLinkDevice,
};
