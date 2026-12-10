const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const config = require("../../src/config");
const userService = require("../../src/services/platform/userService");
const db = require("../../src/database/db");

const { PLATFORM_ADMIN_USERNAME } = userService;

async function provisionDeviceKey() {
	if (!config.deviceSecrets.usesDefaultKey) return;
	const [device] = await db.query(
		"SELECT id FROM devices WHERE COALESCE(config->>'password', '') <> '' LIMIT 1",
	);
	if (device) return; // 舊資料仍以原金鑰解密

	const envPath = process.env.ENV_FILE || path.resolve(".env");
	const env = await fs.readFile(envPath, "utf8").catch((error) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (env === null) return;

	const entry = `DEVICE_SECRETS_KEY=${crypto.randomBytes(32).toString("hex")}`;
	const pattern = /^[ \t]*DEVICE_SECRETS_KEY[ \t]*=[^\r\n]*/gm;
	const updatedEnv = pattern.test(env) ? env.replace(pattern, entry) : `${env}\n${entry}\n`;
	const temporaryPath = `${envPath}.${crypto.randomUUID()}.tmp`;
	await fs.writeFile(temporaryPath, updatedEnv, { mode: 0o600, flag: "wx" });
	try {
		await fs.rename(temporaryPath, envPath);
	} finally {
		await fs.rm(temporaryPath, { force: true });
	}
}

async function createAdmin({ resetPassword = false } = {}) {
	try {
		if (resetPassword) {
			await userService.resetBootstrapAdminPassword();
			console.log(`[createAdmin] 已復原平台管理員密碼：${PLATFORM_ADMIN_USERNAME}`);
			return;
		}

		const [existing] = await db.query("SELECT id FROM active_users WHERE username = ?", [PLATFORM_ADMIN_USERNAME]);
		if (!existing) await provisionDeviceKey();

		const updated = await userService.createBootstrapAdminUser();
		console.log(updated
			? `[createAdmin] 管理員已設定：${PLATFORM_ADMIN_USERNAME}`
			: `[createAdmin] 已存在管理員：${PLATFORM_ADMIN_USERNAME}`);
	} catch (error) {
		console.error(`[createAdmin] 失敗：${error.message}`);
		process.exitCode = 1;
	} finally {
		await db.close();
	}
}

if (require.main === module) {
	const args = process.argv.slice(2);
	if (args.length === 0 || (args.length === 1 && args[0] === "--reset-password")) {
		createAdmin({ resetPassword: args.length === 1 });
	} else {
		console.error("用法：node scripts/runtime/createAdmin.js [--reset-password]");
		process.exitCode = 1;
	}
}

module.exports = { createAdmin };
