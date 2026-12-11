/**
 * 權限目錄 SSOT（方案 A：catalog 完全主導 registry 與權限碼）
 * - 父層 system.{module}：模組進入（路由 / 模組 GET）
 * - 子層 system.{module}.{action}：細項操作
 * - ui：導覽／registry 用欄位；無 ui 者僅參與 RBAC（如 system.home）
 */

const LOCATION_MUTATION_CHILDREN = [
  { code: "location.create", name: "地點新增", sort_order: 1 },
  { code: "location.update", name: "地點編輯", sort_order: 2 },
  { code: "location.delete", name: "地點刪除", sort_order: 3 },
];

const SHARED_MODULES = [
  {
    code: "system.home",
    name: "首頁",
    sort_order: 0,
    children: [{ code: "settings.update", name: "設定編輯", sort_order: 1 }],
  },
  {
    code: "system.equipment_management",
    name: "設備管理",
    sort_order: 1,
    children: [
      { code: "device.create", name: "設備新增", sort_order: 1 },
      { code: "device.update", name: "設備編輯", sort_order: 2 },
      { code: "device.delete", name: "設備刪除", sort_order: 3 },
    ],
    ui: {
      id: 1,
      icon: "device",
      description: "設備管理系統",
      category: "core",
      routePrefix: "/core/device",
      featureKey: null,
    },
  },
  {
    code: "system.personnel",
    name: "人員管理",
    sort_order: 2,
    children: [
      { code: "group.create", name: "群組新增", sort_order: 1 },
      { code: "group.update", name: "群組編輯", sort_order: 2 },
      { code: "group.delete", name: "群組刪除", sort_order: 3 },
      { code: "person.create", name: "人員新增", sort_order: 4 },
      { code: "person.update", name: "人員編輯", sort_order: 5 },
      { code: "person.delete", name: "人員刪除", sort_order: 6 },
      { code: "person.export", name: "人員匯出", sort_order: 7 },
    ],
    ui: {
      id: 2,
      icon: "user-management",
      description: "人員管理系統",
      category: "core",
      routePrefix: "/core/personnel",
      featureKey: null,
    },
  },
  {
    code: "system.alert_log",
    name: "警示紀錄",
    sort_order: 3,
    children: [
      { code: "alert.ignore", name: "警報忽視", sort_order: 1 },
      { code: "report.export", name: "報表匯出", sort_order: 2 },
      { code: "alert.view", name: "警報設定查看", sort_order: 3 },
      { code: "alert.create", name: "警報新增", sort_order: 4 },
      { code: "alert.update", name: "警報編輯", sort_order: 5 },
      { code: "alert.delete", name: "警報刪除", sort_order: 6 },
      { code: "playback", name: "影像回放", sort_order: 7 },
    ],
    ui: {
      id: 3,
      icon: "alert-log",
      description: "系統警示與紀錄查詢",
      category: "core",
      routePrefix: "/core/alert-log",
      featureKey: null,
    },
  },
  {
    code: "system.operational_log",
    name: "營運事件",
    sort_order: 4,
    children: [{ code: "report.export", name: "報表匯出", sort_order: 1 }],
    ui: {
      id: 19,
      icon: "maintenance",
      description: "現場營運事件與控制歷程查詢",
      category: "core",
      routePrefix: "/core/operational-log",
      featureKey: null,
    },
  },
  {
    code: "system.people_counting",
    name: "人流統計",
    profileNames: { central: "門禁管理" },
    sort_order: 10,
    children: [
      ...LOCATION_MUTATION_CHILDREN,
      { code: "report.full", name: "完整報表", sort_order: 4 },
      { code: "device_sync", name: "門禁設備同步", sort_order: 5 },
      { code: "sync.edit", name: "門禁名單編輯", sort_order: 6 },
      { code: "statistics.reset", name: "重置統計", sort_order: 7 },
      { code: "door.control", name: "門控", sort_order: 8 },
    ],
    ui: {
      id: 6,
      icon: "people-counting",
      description: "人流統計與管理",
      profileDescriptions: { central: "門禁管理與進出統計" },
      category: "access-control",
      routePrefix: "/access-control/people-counting",
      featureKey: "people_counting",
    },
  },
  {
    code: "system.roll_call",
    name: "時段簽到",
    sort_order: 13,
    children: [
      ...LOCATION_MUTATION_CHILDREN,
      { code: "assignment.view", name: "確認排班", sort_order: 4 },
      { code: "assignment.edit", name: "排班編輯", sort_order: 5 },
      { code: "device_sync", name: "門禁設備同步", sort_order: 6 },
      { code: "sync.edit", name: "門禁名單編輯", sort_order: 7 },
      { code: "statistics.reset", name: "重置統計", sort_order: 8 },
    ],
    ui: {
      id: 22,
      icon: "rollCall",
      description: "時段簽到（應到、實到、未到）",
      category: "access-control",
      routePrefix: "/access-control/roll-call",
      featureKey: "roll_call",
    },
  },
  {
    code: "system.environment",
    name: "環境品質",
    sort_order: 11,
    children: [
      ...LOCATION_MUTATION_CHILDREN,
      { code: "report.full", name: "完整報表", sort_order: 4 },
    ],
    ui: {
      id: 5,
      icon: "environment",
      description: "環境品質監測與管理",
      category: "security",
      routePrefix: "/security/environment",
      featureKey: "environment",
    },
  },
  {
    code: "system.vehicle_access",
    name: "車輛管理",
    sort_order: 12,
    children: [
      ...LOCATION_MUTATION_CHILDREN,
      { code: "plate.manage", name: "車牌管理", sort_order: 4 },
      { code: "plate.create", name: "車牌新增", sort_order: 5 },
      { code: "plate.update", name: "車牌編輯", sort_order: 6 },
      { code: "plate.delete", name: "車牌刪除", sort_order: 7 },
      { code: "report.full", name: "完整報表", sort_order: 8 },
      { code: "statistics.reset", name: "重置統計", sort_order: 9 },
      { code: "barrier.control", name: "道閘控制", sort_order: 10 },
    ],
    ui: {
      id: 7,
      icon: "vehicle-access",
      description: "車輛管理系統",
      category: "access-control",
      routePrefix: "/access-control/vehicle-access",
      featureKey: "vehicle_access",
    },
  },
  {
    code: "system.video_surveillance",
    name: "影像監控",
    sort_order: 13,
    children: [
      { code: "stream.control", name: "串流控制", sort_order: 1 },
      { code: "playback", name: "影像回放", sort_order: 2 },
      { code: "playback.download", name: "回放下載", sort_order: 3 },
    ],
    ui: {
      id: 8,
      icon: "surveillance",
      description: "影像即時監看（RTSP→WebRTC）；回放外開所屬 NVR 網頁",
      category: "access-control",
      routePrefix: "/access-control/surveillance",
      featureKey: "surveillance",
    },
  },
];

/** Central 專屬模組 */
const CENTRAL_MODULES = [
  {
    code: "system.area_point_map",
    name: "全區點位圖",
    sort_order: 5,
    children: [
      { code: "zone.delete", name: "區域刪除", sort_order: 1 },
      { code: "location.delete", name: "地點刪除", sort_order: 2 },
    ],
    ui: {
      id: 4,
      icon: "map",
      description: "整合區域平面圖與全區點位圖的空間視覺化系統",
      category: "core",
      routePrefix: "/core/area-point-map",
      featureKey: null,
    },
  },
  {
    code: "system.elevator",
    name: "電梯管理",
    sort_order: 19,
    children: [
      ...LOCATION_MUTATION_CHILDREN,
      { code: "report.full", name: "完整報表", sort_order: 4 },
      { code: "device.control", name: "呼梯控制", sort_order: 5 },
      { code: "floor.manage", name: "樓層管理", sort_order: 6 },
    ],
    ui: {
      id: 12,
      icon: "elevator",
      description: "電梯監控與管理",
      category: "access-control",
      routePrefix: "/access-control/elevator",
      featureKey: "elevator",
    },
  },
  {
    code: "system.lighting",
    name: "照明系統",
    sort_order: 20,
    children: [
      ...LOCATION_MUTATION_CHILDREN,
      { code: "device.control", name: "開關控制", sort_order: 4 },
      { code: "schedule.edit", name: "時間排程編輯", sort_order: 5 },
    ],
    ui: {
      id: 9,
      icon: "lighting",
      description: "照明設備控制與監控",
      category: "utilities",
      routePrefix: "/utilities/lighting",
      featureKey: "lighting",
    },
  },
  {
    code: "system.hvac",
    name: "空調系統",
    sort_order: 21,
    children: [
      ...LOCATION_MUTATION_CHILDREN,
      { code: "device.control", name: "開關控制", sort_order: 4 },
      { code: "schedule.edit", name: "時間排程編輯", sort_order: 5 },
    ],
    ui: {
      id: 10,
      icon: "hvac",
      description: "空調系統控制與監控",
      category: "utilities",
      routePrefix: "/utilities/hvac",
      featureKey: "hvac",
    },
  },
  {
    code: "system.power",
    name: "電力系統",
    sort_order: 22,
    children: LOCATION_MUTATION_CHILDREN,
    ui: {
      id: 11,
      icon: "power",
      description: "電力系統監控與管理",
      category: "utilities",
      routePrefix: "/utilities/power",
      featureKey: "power",
    },
  },
  {
    code: "system.energy",
    name: "能源管理",
    sort_order: 23,
    children: [
      { code: "report.full", name: "完整報表", sort_order: 1 },
      { code: "settings.update", name: "設定編輯", sort_order: 2 },
    ],
    ui: {
      id: 22,
      icon: "energy",
      description: "數位電表／水表能耗監測、參考費率與契約容量告警",
      category: "utilities",
      routePrefix: "/utilities/energy",
      featureKey: "energy",
    },
  },
  {
    code: "system.drainage",
    name: "排水系統",
    sort_order: 24,
    children: LOCATION_MUTATION_CHILDREN,
    ui: {
      id: 13,
      icon: "drainage",
      description: "排水系統監控與管理",
      category: "utilities",
      routePrefix: "/utilities/drainage",
      featureKey: "drainage",
    },
  },
  {
    code: "system.air_circulation",
    name: "空氣循環",
    sort_order: 25,
    children: LOCATION_MUTATION_CHILDREN,
    ui: {
      id: 14,
      icon: "air-circulation",
      description: "空氣循環監控與管理",
      category: "utilities",
      routePrefix: "/utilities/air-circulation",
      featureKey: "air_circulation",
    },
  },
  {
    code: "system.fire",
    name: "消防系統",
    sort_order: 26,
    children: LOCATION_MUTATION_CHILDREN,
    ui: {
      id: 15,
      icon: "fire",
      description: "消防設備監控與管理",
      category: "security",
      routePrefix: "/security/fire",
      featureKey: "fire",
    },
  },
  {
    code: "system.emergency_rescue",
    name: "緊急求救",
    sort_order: 27,
    children: LOCATION_MUTATION_CHILDREN,
    ui: {
      id: 17,
      icon: "emergency",
      description: "緊急求救與通報系統",
      category: "security",
      routePrefix: "/security/emergency",
      featureKey: "emergency_rescue",
    },
  },
  {
    code: "system.smoke_alarm",
    name: "煙霧警報",
    sort_order: 28,
    children: LOCATION_MUTATION_CHILDREN,
    ui: {
      id: 18,
      icon: "smoke-alarm",
      description: "煙霧警報監控與管理",
      category: "security",
      routePrefix: "/security/smoke-alarm",
      featureKey: "smoke_alarm",
    },
  },
  {
    code: "system.intercom",
    name: "對講系統",
    sort_order: 29,
    children: [
      ...LOCATION_MUTATION_CHILDREN,
      { code: "ring", name: "室內語音廣播／對講", sort_order: 4 },
    ],
    ui: {
      id: 16,
      icon: "intercom",
      description: "室內機對講與緊急廣播（皆須接聽、不經主機）",
      category: "security",
      routePrefix: "/security/intercom",
      featureKey: "intercom",
    },
  },
  {
    code: "system.security",
    name: "保全系統",
    sort_order: 30,
    children: [
      ...LOCATION_MUTATION_CHILDREN,
      { code: "schedule.edit", name: "時段計畫編輯", sort_order: 4 },
    ],
    ui: {
      id: 22,
      icon: "security",
      description: "平面圖監看；許可時段外 DI／門禁／讀卡活動告警",
      category: "security",
      routePrefix: "/security/guard",
      featureKey: "security",
    },
  },
  {
    code: "system.multimedia",
    name: "多媒體資訊",
    sort_order: 31,
    children: [{ code: "settings.update", name: "設定編輯", sort_order: 1 }],
    ui: {
      id: 21,
      icon: "video-wall",
      description: "整合電視牆模組、多媒體伺服器、資訊平台",
      category: "multimedia",
      routePrefix: "/multimedia",
      featureKey: "multimedia",
    },
  },
];

const MODULES = [...SHARED_MODULES, ...CENTRAL_MODULES];

const MODBUS_CONTROL_SCOPE_PERMISSION = {
  lighting: "system.lighting.device.control",
  hvac: "system.hvac.device.control",
};

const LOCATION_TYPE_MODULE = {
  people_counting: "system.people_counting",
  roll_call: "system.roll_call",
  environment: "system.environment",
  vehicle_access: "system.vehicle_access",
  lighting: "system.lighting",
  hvac: "system.hvac",
  power: "system.power",
  drainage: "system.drainage",
  air_circulation: "system.air_circulation",
  fire: "system.fire",
  emergency_rescue: "system.emergency_rescue",
  smoke_alarm: "system.smoke_alarm",
  elevator: "system.elevator",
  intercom: "system.intercom",
  security: "system.security",
};

const normalizeProfile = (profile) =>
  profile === "construction" ? "construction" : "central";

const resolveCatalogName = (mod, profile) => {
  const p = normalizeProfile(profile);
  return mod.profileNames?.[p] ?? mod.name;
};

const resolveCatalogUiDescription = (ui, profile) => {
  if (!ui) return undefined;
  const p = normalizeProfile(profile);
  return ui.profileDescriptions?.[p] ?? ui.description;
};

function getCatalogModulesForProfile(profile) {
  const p = normalizeProfile(profile);
  if (p === "construction") return SHARED_MODULES;
  return MODULES;
}

function buildPermissionSeedRows(modules, profile = "central") {
  const rows = [];
  for (const mod of modules) {
    rows.push({
      code: mod.code,
      category: "system",
      parent_code: null,
      name: resolveCatalogName(mod, profile),
      sort_order: mod.sort_order,
    });
    for (const child of mod.children) {
      const rbacModule = child.rbac_module ?? mod.code;
      rows.push({
        code: `${rbacModule}.${child.code}`,
        category: "system",
        parent_code: mod.code,
        name: child.name,
        sort_order: child.sort_order,
      });
    }
  }
  return rows;
}

function getPermissionSeedRows(profile = resolveDeploymentProfile()) {
  const p = normalizeProfile(profile);
  const modules = getCatalogModulesForProfile(p);
  return buildPermissionSeedRows(modules, p);
}

function collectPermissionCodesFromModules(modules) {
  const codes = [];
  for (const mod of modules) {
    codes.push(mod.code);
    for (const child of mod.children) {
      const rbacModule = child.rbac_module ?? mod.code;
      codes.push(`${rbacModule}.${child.code}`);
    }
  }
  return codes;
}

function getAllPermissionCodes(profile) {
  const modules =
    profile == null ? MODULES : getCatalogModulesForProfile(profile);
  return collectPermissionCodesFromModules(modules);
}

const getModuleByCode = (code, profile = resolveDeploymentProfile()) => {
  const modules = getCatalogModulesForProfile(profile);
  return modules.find((m) => m.code === code) ?? null;
};

const getModuleDisplayNameByCode = (
  code,
  profile = resolveDeploymentProfile(),
) => {
  const mod = getModuleByCode(code, profile);
  return mod ? resolveCatalogName(mod, profile) : null;
};

const ALERT_SOURCE_EXTRA_LABELS = {
  device: "設備",
  energy: "能源管理",
};

/** 警報／報表 alert.source → 顯示名稱（依部署 profile，對齊 catalog） */
const getAlertSourceLabel = (source, profile = resolveDeploymentProfile()) => {
  const key = String(source || "").trim();
  if (!key) return "未知";
  const moduleCode = LOCATION_TYPE_MODULE[key];
  if (moduleCode) {
    const label = getModuleDisplayNameByCode(moduleCode, profile);
    if (label) return label;
  }
  return ALERT_SOURCE_EXTRA_LABELS[key] ?? key;
};

const toRegistryModule = (catalogMod, profile) => {
  const ui = catalogMod.ui;
  if (!ui) return null;
  return {
    id: ui.id,
    name: resolveCatalogName(catalogMod, profile),
    icon: ui.icon,
    description: resolveCatalogUiDescription(ui, profile),
    category: ui.category,
    routePrefix: ui.routePrefix,
    featureKey: ui.featureKey ?? null,
    permissionCode: catalogMod.code,
    ...(ui.enabled === false ? { enabled: false } : {}),
  };
};

function resolveDeploymentProfile() {
  try {
    const config = require("../config");
    return config?.license?.deploymentProfile === "construction"
      ? "construction"
      : "central";
  } catch {
    return "central";
  }
}

function getPermissionCodesForDeployment() {
  return getAllPermissionCodes(resolveDeploymentProfile());
}

/** 首頁／儀表板外觀設定（system_settings key）寫入子權限 */
const HOME_SETTINGS_PERMISSION = "system.home.settings.update";

const isHomeAppearanceSettingKey = (key) => {
  if (key == null || typeof key !== "string") return false;
  return key.startsWith("home_") || key.startsWith("safety_banner_");
};

/** GET 時不存在可回 null 的 key（首頁外觀＋平台導覽） */
const isOptionalSettingReadKey = (key) => {
  if (key == null || typeof key !== "string") return false;
  return isHomeAppearanceSettingKey(key) || key === "setup_wizard";
};

module.exports = {
  LOCATION_TYPE_MODULE,
  MODBUS_CONTROL_SCOPE_PERMISSION,
  HOME_SETTINGS_PERMISSION,
  isHomeAppearanceSettingKey,
  isOptionalSettingReadKey,
  getCatalogModulesForProfile,
  getPermissionSeedRows,
  getAllPermissionCodes,
  resolveDeploymentProfile,
  getPermissionCodesForDeployment,
  getModuleDisplayNameByCode,
  getAlertSourceLabel,
  toRegistryModule,
};
