const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const config = require("../../src/config");
const userService = require("../../src/services/platform/userService");
const { generateTemporaryPassword } = require("../../src/services/platform/passwordPolicy");
const db = require("../../src/database/db");

const ADMIN_USERNAME = "admin";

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

async function createAdmin() {
	try {
		const existing = await db.query("SELECT id FROM users WHERE username = ?", [ADMIN_USERNAME]);

		if (existing.length > 0) {
			console.log(`[createAdmin] 已存在管理員：${ADMIN_USERNAME}`);
			return;
		}

		await provisionDeviceKey();
		console.log(`[createAdmin] 正在建立管理員（${ADMIN_USERNAME}）…`);
		const password = generateTemporaryPassword();
		const user = await userService.createBootstrapAdminUser({
			username: ADMIN_USERNAME,
			password,
		});

		console.log(`[createAdmin] 成功：${user.username}（${user.role}/${user.status}）`);
		console.log(`[bootstrap-password] ${password}`);
	} catch (error) {
		console.error(`[createAdmin] 失敗：${error.message}`);
		process.exit(1);
	} finally {
		await db.close();
	}
}

if (require.main === module) {
	createAdmin();
}

module.exports = { createAdmin };
