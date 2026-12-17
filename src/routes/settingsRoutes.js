const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const settingsService = require("../services/platform/settingsService");
const { isProtectedSettingKey } = require("../services/license/licenseStore");
const {
	authenticate,
	requireAdmin,
	requirePermission,
} = require("../middleware/authMiddleware");
const {
	HOME_SETTINGS_PERMISSION,
	isHomeAppearanceSettingKey,
	isOptionalSettingReadKey,
} = require("../access/catalog");
const asyncHandler = require("../utils/asyncHandler");
const { validateRequired } = require("../middleware/validation");
const logger = require("../utils/logger");
const C = require("../utils/apiErrorCodes");
const { getUploadsDir, resolveUploadFilePath } = require("../utils/baDataPaths");

const routeLogger = logger.createLogger("settingsRoutes");

const router = express.Router();

/** 授權帳本與舊授權鍵不得經通用設定 API 寫入（僅能走 /api/license*） */
const rejectProtectedSettingWrite = (req, res, next) => {
	const key = req.params?.key ?? req.body?.key;
	if (!isProtectedSettingKey(key)) return next();
	return res.sendFailure(
		{
			code: C.PERMISSION_DENIED,
			message: "此設定僅能透過授權 API 維護",
			details: { key },
		},
		403,
	);
};

/** 首頁外觀 key → system.home.settings.update；其餘仍僅 admin */
const requireSettingWrite = (req, res, next) => {
	if (req.user?.role === "admin") {
		return next();
	}
	const key = req.params?.key ?? req.body?.key;
	if (key != null && isHomeAppearanceSettingKey(String(key))) {
		return requirePermission(HOME_SETTINGS_PERMISSION)(req, res, next);
	}
	return requireAdmin(req, res, next);
};

// 確保上傳目錄存在
const uploadsDir = getUploadsDir("settings");

// 配置 multer 儲存設定
const storage = multer.diskStorage({
	destination: (req, file, cb) => {
		cb(null, uploadsDir);
	},
	filename: (req, file, cb) => {
		// 生成唯一檔名：時間戳 + 原始檔名
		const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
		const ext = path.extname(file.originalname);
		const name = path.basename(file.originalname, ext);
		cb(null, `${name}-${uniqueSuffix}${ext}`);
	}
});

// 檔案過濾器：允許圖片與影片
const fileFilter = (req, file, cb) => {
	const allowedMimes = [
		"image/jpeg",
		"image/jpg",
		"image/png",
		"image/gif",
		"image/webp",
		"video/mp4",
		"video/webm",
		"video/ogg"
	];
	if (allowedMimes.includes(file.mimetype)) {
		cb(null, true);
	} else {
		cb(
			new Error("不支援的檔案格式，僅允許上傳圖片（JPEG, PNG, GIF, WEBP）或影片（MP4, WEBM, OGG）"),
			false
		);
	}
};

// 配置 multer（圖片 10MB、影片 100MB）
const upload = multer({
	storage,
	fileFilter,
	limits: {
		fileSize: 100 * 1024 * 1024 // 100MB（影片通常較大）
	}
});

/**
 * 取得所有系統設定
 * GET /api/settings
 * 需要認證
 */
router.get("/", authenticate, asyncHandler(async (req, res) => {
	const settings = (await settingsService.getAllSettings()).filter(
		(row) => !isProtectedSettingKey(row.key),
	);
	res.sendSuccess({ settings });
}));

/**
 * 取得單一系統設定
 * GET /api/settings/:key
 * 需要認證
 */
router.get("/:key", authenticate, asyncHandler(async (req, res) => {
	const { key } = req.params;
	if (isProtectedSettingKey(key)) {
		return res.sendFailure(
			{
				code: C.SETTINGS_KEY_NOT_FOUND,
				message: `設定不存在: ${key}`,
				details: { key },
			},
			404,
		);
	}
	const isOptionalKey = isOptionalSettingReadKey(String(key));
	const setting = await settingsService.getSettingByKey(key, {
		throwIfNotFound: !isOptionalKey,
	});
	res.sendSuccess({ setting });
}));

/**
 * 批量取得系統設定
 * POST /api/settings/batch
 * Body: { keys: ["key1", "key2", ...] }
 * 需要認證
 */
router.post("/batch", authenticate, asyncHandler(async (req, res) => {
	const { keys } = req.body;
	
	if (!Array.isArray(keys) || keys.length === 0) {
		return res.sendFailure(
			{
				code: C.SETTINGS_INVALID_BATCH_KEYS,
				message: "keys 必須為非空陣列",
				details: null,
			},
			400,
		);
	}
	
	const settings = await settingsService.getSettingsByKeys(
		keys.filter((key) => !isProtectedSettingKey(key)),
	);
	res.sendSuccess({ settings });
}));

/**
 * 建立或更新系統設定
 * PUT /api/settings/:key
 * Body: { value: "...", description?: "..." }
 * 需要管理員權限
 */
router.put("/:key", authenticate, rejectProtectedSettingWrite, requireSettingWrite, validateRequired("value"), asyncHandler(async (req, res) => {
	const { key } = req.params;
	const { value, description } = req.body;
	
	const setting = await settingsService.upsertSetting(key, value, description);
	res.sendSuccess({ setting });
}));

/**
 * 上傳檔案並更新設定
 * POST /api/settings/upload
 * FormData: { key: "setting_key", file: <File> }
 * 需要管理員權限
 */
router.post("/upload", authenticate, requireSettingWrite, upload.single("file"), asyncHandler(async (req, res) => {
	if (!req.file) {
		return res.sendFailure(
			{
				code: C.SETTINGS_UPLOAD_FILE_MISSING,
				message: "未提供檔案",
				details: null,
			},
			400,
		);
	}
	
	const { key } = req.body;
	if (!key) {
		// 如果上傳成功但沒有 key，刪除已上傳的檔案
		fs.unlinkSync(req.file.path);
		return res.sendFailure(
			{
				code: C.SETTINGS_UPLOAD_KEY_MISSING,
				message: "設定鍵名 (key) 為必填",
				details: null,
			},
			400,
		);
	}
	
	if (isProtectedSettingKey(key)) {
		fs.unlinkSync(req.file.path);
		return res.sendFailure(
			{
				code: C.PERMISSION_DENIED,
				message: "此設定僅能透過授權 API 維護",
				details: { key },
			},
			403,
		);
	}

	// 先刪除該 key 的舊有上傳檔案，避免孤兒檔案累積
	const existingSetting = await settingsService.getSettingByKey(key);
	if (existingSetting?.value?.startsWith?.("/uploads/settings/")) {
		const oldFilePath = resolveUploadFilePath(existingSetting.value);
		if (oldFilePath && fs.existsSync(oldFilePath)) {
			try {
				fs.unlinkSync(oldFilePath);
			} catch (err) {
				routeLogger.warn("刪除舊檔案失敗（不中斷流程）", {
					oldFilePath,
					error: err?.message || String(err),
					module: "settingsRoutes",
				});
				// 不中斷流程，繼續儲存新檔
			}
		}
	}
	
	// 生成檔案 URL（相對於伺服器根目錄）
	const fileUrl = `/uploads/settings/${path.basename(req.file.path)}`;
	
	// 儲存設定（URL）
	const setting = await settingsService.upsertSetting(key, fileUrl, `上傳的檔案: ${req.file.originalname}`);
	
	res.sendSuccess({ 
		setting,
		file: {
			originalName: req.file.originalname,
			filename: req.file.filename,
			url: fileUrl,
			size: req.file.size
		}
	});
}));

/**
 * 刪除系統設定
 * DELETE /api/settings/:key
 * 需要管理員權限
 */
router.delete("/:key", authenticate, rejectProtectedSettingWrite, requireSettingWrite, asyncHandler(async (req, res) => {
	const { key } = req.params;
	
	// 先取得設定值，如果是檔案 URL，則刪除檔案
	const setting = await settingsService.getSettingByKey(key);
	if (setting && setting.value) {
		// 檢查是否為上傳的檔案 URL
		if (setting.value.startsWith("/uploads/settings/")) {
			const filePath = resolveUploadFilePath(setting.value);
			if (filePath && fs.existsSync(filePath)) {
				try {
					fs.unlinkSync(filePath);
				} catch (error) {
					routeLogger.warn("刪除檔案失敗（不中斷流程）", {
						filePath,
						error: error?.message || String(error),
						module: "settingsRoutes",
					});
					// 繼續執行，不中斷刪除設定
				}
			}
		}
	}
	
	const deleted = await settingsService.deleteSetting(key);
	if (!deleted) {
		return res.sendFailure(
			{
				code: C.SETTINGS_KEY_NOT_FOUND,
				message: `設定不存在: ${key}`,
				details: { key },
			},
			404,
		);
	}
	
	res.sendSuccess({ message: "設定已刪除" });
}));

module.exports = router;
