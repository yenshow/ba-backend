/**
 * 701 地點門點對應（data_source=soyal；純函式）
 */

const normalizeIoBank = (value) => {
  const s = String(value || "Main").trim();
  if (/^wg$/i.test(s)) return "WG";
  return "Main";
};

const toOptionalDeviceId = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.trunc(n);
};

const toNode = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return 0;
  return Math.trunc(n);
};

const toArea = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.trunc(n);
};

const toDoor = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.trunc(n);
};

/**
 * 從 API／表單 config 寫入 DB snake 欄位（data_source=soyal）。
 * 回傳物件可展開進 system_config；非 soyal 時清空綁定。
 */
const toStoredSoyalBindings = (config = {}) => {
  const dataSource = String(config.dataSource || config.data_source || "").trim();
  if (dataSource !== "soyal") {
    return {
      entry_soyal_device_id: null,
      exit_soyal_device_id: null,
      entry_soyal_area: null,
      entry_soyal_node: null,
      entry_soyal_door: null,
      entry_soyal_io_bank: null,
      exit_soyal_area: null,
      exit_soyal_node: null,
      exit_soyal_door: null,
      exit_soyal_io_bank: null,
      // 明確清除舊扁平 soyal_link
      soyal_link: null,
    };
  }

  // UI／契約：單一 701 主機共用；出入口只分 Area／站／門
  const sharedHost =
    toOptionalDeviceId(
      config.entrySoyalDeviceId ?? config.entry_soyal_device_id,
    ) ??
    toOptionalDeviceId(
      config.exitSoyalDeviceId ?? config.exit_soyal_device_id,
    );

  return {
    entry_soyal_device_id: sharedHost,
    exit_soyal_device_id: sharedHost,
    entry_soyal_area: toArea(config.entrySoyalArea ?? config.entry_soyal_area),
    entry_soyal_node: toNode(config.entrySoyalNode ?? config.entry_soyal_node),
    entry_soyal_door: toDoor(config.entrySoyalDoor ?? config.entry_soyal_door),
    entry_soyal_io_bank: normalizeIoBank(
      config.entrySoyalIoBank ?? config.entry_soyal_io_bank,
    ),
    exit_soyal_area: toArea(config.exitSoyalArea ?? config.exit_soyal_area),
    exit_soyal_node: toNode(config.exitSoyalNode ?? config.exit_soyal_node),
    exit_soyal_door: toDoor(config.exitSoyalDoor ?? config.exit_soyal_door),
    exit_soyal_io_bank: normalizeIoBank(
      config.exitSoyalIoBank ?? config.exit_soyal_io_bank,
    ),
    soyal_link: null,
  };
};

/** DB → API merge 輸入（camel） */
const toApiSoyalBindings = (c = {}) => {
  const entryDeviceId = toOptionalDeviceId(c.entry_soyal_device_id);
  const exitDeviceId = toOptionalDeviceId(c.exit_soyal_device_id);
  const sharedHost = entryDeviceId ?? exitDeviceId;
  // 相容舊 soyal_link（單門點）→ 當作入口
  const legacy = c.soyal_link;
  if (!sharedHost && legacy?.enabled) {
    return {
      entrySoyalDeviceId: null,
      exitSoyalDeviceId: null,
      entrySoyalArea: toArea(legacy.area),
      entrySoyalNode: toNode(legacy.node),
      entrySoyalDoor: toDoor(legacy.door),
      entrySoyalIoBank: normalizeIoBank(legacy.io_bank ?? legacy.ioBank),
      exitSoyalArea: 0,
      exitSoyalNode: 0,
      exitSoyalDoor: 1,
      exitSoyalIoBank: "Main",
    };
  }

  return {
    entrySoyalDeviceId: sharedHost,
    exitSoyalDeviceId: sharedHost,
    entrySoyalArea: toArea(c.entry_soyal_area),
    entrySoyalNode: toNode(c.entry_soyal_node),
    entrySoyalDoor: toDoor(c.entry_soyal_door),
    entrySoyalIoBank: normalizeIoBank(c.entry_soyal_io_bank),
    exitSoyalArea: toArea(c.exit_soyal_area),
    exitSoyalNode: toNode(c.exit_soyal_node),
    exitSoyalDoor: toDoor(c.exit_soyal_door),
    exitSoyalIoBank: normalizeIoBank(c.exit_soyal_io_bank),
  };
};

/**
 * 有效入口／出口綁定（供 status／排他）。
 * @returns {{ role: 'entry'|'exit', deviceId: number|null, area: number, node: number, door: number, ioBank: string }[]}
 */
const listEnabledSoyalEndpoints = (systemConfig) => {
  const cfg = systemConfig || {};
  const dataSource = String(cfg.data_source || cfg.dataSource || "").trim();
  const out = [];

  if (dataSource === "soyal") {
    for (const role of ["entry", "exit"]) {
      const prefix = role === "entry" ? "entry_soyal" : "exit_soyal";
      const camel =
        role === "entry"
          ? {
              deviceId: cfg.entrySoyalDeviceId ?? cfg.entry_soyal_device_id,
              area: cfg.entrySoyalArea ?? cfg.entry_soyal_area,
              node: cfg.entrySoyalNode ?? cfg.entry_soyal_node,
              door: cfg.entrySoyalDoor ?? cfg.entry_soyal_door,
              ioBank: cfg.entrySoyalIoBank ?? cfg.entry_soyal_io_bank,
            }
          : {
              deviceId: cfg.exitSoyalDeviceId ?? cfg.exit_soyal_device_id,
              area: cfg.exitSoyalArea ?? cfg.exit_soyal_area,
              node: cfg.exitSoyalNode ?? cfg.exit_soyal_node,
              door: cfg.exitSoyalDoor ?? cfg.exit_soyal_door,
              ioBank: cfg.exitSoyalIoBank ?? cfg.exit_soyal_io_bank,
            };
      const node = toNode(camel.node ?? cfg[`${prefix}_node`]);
      if (node < 1) continue;
      out.push({
        role,
        deviceId: toOptionalDeviceId(camel.deviceId),
        area: toArea(camel.area),
        node,
        door: toDoor(camel.door),
        ioBank: normalizeIoBank(camel.ioBank),
      });
    }
    return out;
  }

  // 舊扁平 soyal_link
  const nested = cfg.soyal_link || cfg.soyalLink;
  if (nested?.enabled) {
    const node = toNode(nested.node);
    if (node >= 1) {
      out.push({
        role: "entry",
        deviceId: toOptionalDeviceId(nested.deviceId ?? nested.device_id),
        area: toArea(nested.area),
        node,
        door: toDoor(nested.door),
        ioBank: normalizeIoBank(nested.io_bank ?? nested.ioBank),
      });
    }
  }
  return out;
};

/** @deprecated 相容 status：回傳第一個有效對應 */
const extractEnabledSoyalMapping = (systemConfig) => {
  const list = listEnabledSoyalEndpoints(systemConfig);
  if (list.length === 0) return null;
  const first = list[0];
  return {
    enabled: true,
    deviceId: first.deviceId,
    area: first.area,
    node: first.node,
    door: first.door,
    ioBank: first.ioBank,
  };
};

/** 綁定鍵：主機＋Area＋站＋門（不含 ioBank；同門不同 bank 仍互斥） */
const soyalEndpointKey = ({ deviceId, area, node, door }) =>
  `${deviceId ?? 0}:${Number(area) || 0}:${Number(node) || 0}:${Number(door) || 1}`;

/**
 * @deprecated 舊扁平；改走 toStoredSoyalBindings
 */
const toStoredSoyalLink = (config = {}) => {
  const raw = config.soyalLink || config.soyal_link;
  if (raw == null) return null;
  const enabled = Boolean(raw.enabled);
  const node = Number(raw.node);
  if (!enabled || !Number.isFinite(node) || node < 1) {
    return {
      enabled: false,
      area: 0,
      node: 0,
      door: 1,
      io_bank: "Main",
    };
  }
  return {
    enabled: true,
    area: Number(raw.area) || 0,
    node,
    door: Number(raw.door) || 1,
    io_bank: normalizeIoBank(raw.ioBank ?? raw.io_bank),
  };
};

const toApiSoyalLink = (stored) => {
  if (!stored || typeof stored !== "object") return undefined;
  return {
    enabled: Boolean(stored.enabled),
    area: Number(stored.area) || 0,
    node: Number(stored.node) || 0,
    door: Number(stored.door) || 1,
    ioBank: normalizeIoBank(stored.io_bank ?? stored.ioBank),
  };
};

module.exports = {
  normalizeIoBank,
  toStoredSoyalBindings,
  toApiSoyalBindings,
  listEnabledSoyalEndpoints,
  extractEnabledSoyalMapping,
  soyalEndpointKey,
  toStoredSoyalLink,
  toApiSoyalLink,
};
