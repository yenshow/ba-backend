const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const db = require("../../database/db");
const config = require("../../config");
const permissionService = require("../../access/permissionService");
const C = require("../../utils/apiErrorCodes");
const { throwApiError } = require("../../utils/apiErrors");
const {
  validateNewPassword,
  generateTemporaryPassword,
} = require("./passwordPolicy");

/** 安裝腳本建立之平台超級管理員（bootstrap）；與一般 role=admin 管理員區分 */
const PLATFORM_ADMIN_USERNAME = "admin";

const isPlatformAdminUser = (user) =>
  user?.username === PLATFORM_ADMIN_USERNAME;

async function hashPassword(password) {
  const saltRounds = 10;
  return await bcrypt.hash(password, saltRounds);
}

async function verifyPassword(password, hash) {
  return await bcrypt.compare(password, hash);
}

function generateToken(user) {
  const payload = {
    id: user.id,
    username: user.username,
    role: user.role,
    tokenVersion: Number(user.token_version) || 0,
  };
  return jwt.sign(payload, config.jwt.secret, {
    expiresIn: config.jwt.expiresIn,
  });
}

function verifyToken(token) {
  try {
    return jwt.verify(token, config.jwt.secret);
  } catch (error) {
    return null;
  }
}

function mapPublicUser(row) {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    status: row.status,
    must_change_password: Boolean(row.must_change_password),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * 驗證 JWT 內 tokenVersion 是否與 DB 一致
 * @returns {Promise<{ ok: true, mustChangePassword: boolean } | { ok: false, code: string, message: string }>}
 */
async function verifyTokenVersion(decoded) {
  if (!decoded?.id) {
    return {
      ok: false,
      code: C.AUTH_TOKEN_INVALID,
      message: "無效的 Token",
    };
  }
  const [user] = await db.query(
    "SELECT token_version, must_change_password FROM active_users WHERE id = ? AND status = 'active'",
    [decoded.id],
  );
  if (!user) {
    return {
      ok: false,
      code: C.AUTH_TOKEN_INVALID,
      message: "無效的 Token",
    };
  }
  const tokenVersion =
    decoded.tokenVersion !== undefined && decoded.tokenVersion !== null
      ? Number(decoded.tokenVersion)
      : 0;
  if (tokenVersion !== (Number(user.token_version) || 0)) {
    return {
      ok: false,
      code: C.AUTH_TOKEN_REVOKED,
      message: "登入已失效，請重新登入",
    };
  }
  return { ok: true, mustChangePassword: Boolean(user.must_change_password) };
}

async function revokeUserTokens(userId) {
  await db.query(
    "UPDATE users SET token_version = token_version + 1 WHERE id = ?",
    [userId],
  );
}

async function logoutUser(userId) {
  await revokeUserTokens(userId);
  return { message: "已登出" };
}

function validateRole(role) {
  const validRoles = ["admin", "user"];
  if (!validRoles.includes(role)) {
    throwApiError(C.USER_ROLE_INVALID, "角色必須為 admin 或 user");
  }
}

function validateStatus(status) {
  const validStatuses = ["active", "inactive"];
  if (!validStatuses.includes(status)) {
    throwApiError(C.USER_STATUS_INVALID, "狀態必須為 active 或 inactive");
  }
}

function buildUserQueryConditions(filters) {
  let whereClause = "WHERE 1=1";
  const params = [];

  if (filters.role) {
    whereClause += " AND role = ?";
    params.push(filters.role);
  }

  if (filters.status) {
    whereClause += " AND status = ?";
    params.push(filters.status);
  }

  return { whereClause, params };
}

/** 僅安裝腳本用：建立首位 admin（無 HTTP 端點；role 固定 admin） */
async function createBootstrapAdminUser({ username, password }) {
  if (!username || !password) {
    throwApiError(C.USER_CREDENTIALS_REQUIRED, "username、password 為必填欄位");
  }
  validateNewPassword(password);

  const existingUser = await db.query(
    "SELECT id FROM active_users WHERE username = ?",
    [username],
  );
  if (existingUser.length > 0) {
    throwApiError(C.USER_USERNAME_EXISTS, "用戶名已存在");
  }

  const passwordHash = await hashPassword(password);
  const result = await db.query(
    "INSERT INTO users (username, password_hash, role, status, must_change_password) VALUES (?, ?, 'admin', 'active', TRUE) RETURNING id",
    [username, passwordHash],
  );
  return await getUserById(result[0].id);
}

async function loginUser(credentials) {
  const { username, password } = credentials;

  if (!username || !password) {
    throwApiError(
      C.USER_CREDENTIALS_REQUIRED,
      "username 和 password 為必填欄位",
    );
  }

  const users = await db.query("SELECT * FROM active_users WHERE username = ?", [
    username,
  ]);
  if (users.length === 0) {
    throwApiError(C.USER_AUTH_FAILED, "用戶名或密碼錯誤");
  }

  const user = users[0];
  if (user.status !== "active") {
    throwApiError(C.USER_AUTH_FAILED, "用戶名或密碼錯誤");
  }

  const isValidPassword = await verifyPassword(password, user.password_hash);
  if (!isValidPassword) {
    throwApiError(C.USER_AUTH_FAILED, "用戶名或密碼錯誤");
  }

  const token = generateToken(user);
  const { codes: permissions } =
    await permissionService.getEffectivePermissionsForUser(user.id, user.role);
  const userInfo = {
    id: user.id,
    username: user.username,
    role: user.role,
    status: user.status,
    must_change_password: Boolean(user.must_change_password),
    permissions,
  };

  return { user: userInfo, token };
}

/**
 * 滑動續期：token 仍有效且剩餘壽命低於 24h 時重簽 JWT
 * @param {object} decoded - 已驗證的 JWT payload（含 id、exp、tokenVersion）
 */
async function refreshUserSession(decoded) {
  const rows = await db.query("SELECT * FROM active_users WHERE id = ?", [decoded.id]);
  if (rows.length === 0) {
    throwApiError(C.AUTH_TOKEN_INVALID, "無效的 Token", { statusCode: 401 });
  }

  const dbUser = rows[0];
  if (dbUser.status !== "active") {
    throwApiError(C.AUTH_TOKEN_INVALID, "無效的 Token", { statusCode: 401 });
  }

  if (Number(decoded.tokenVersion ?? 0) !== Number(dbUser.token_version)) {
    throwApiError(C.AUTH_TOKEN_REVOKED, "登入已失效，請重新登入", { statusCode: 401 });
  }

  const { codes: permissions } =
    await permissionService.getEffectivePermissionsForUser(
      dbUser.id,
      dbUser.role,
    );
  const userInfo = {
    id: dbUser.id,
    username: dbUser.username,
    role: dbUser.role,
    status: dbUser.status,
    must_change_password: Boolean(dbUser.must_change_password),
    permissions,
  };

  const thresholdMs = config.jwt.refreshThresholdMs;
  const remainingMs = decoded?.exp ? decoded.exp * 1000 - Date.now() : null;

  if (remainingMs !== null && remainingMs > thresholdMs) {
    return { refreshed: false, user: userInfo };
  }

  const token = generateToken(dbUser);
  return { refreshed: true, user: userInfo, token };
}

async function getUsers(filters = {}) {
  const { role, status, limit, offset, orderBy, order, currentUser } = filters;

  const parsedLimit =
    limit !== undefined && limit !== null
      ? Math.max(1, Math.floor(Number(limit)))
      : 100;
  const parsedOffset =
    offset !== undefined && offset !== null
      ? Math.max(0, Math.floor(Number(offset)))
      : 0;

  const { whereClause, params } = buildUserQueryConditions({ role, status });
  let scopedWhere = whereClause;
  const scopedParams = [...params];
  if (currentUser && !isPlatformAdminUser(currentUser)) {
    scopedWhere += " AND username != ?";
    scopedParams.push(PLATFORM_ADMIN_USERNAME);
  }

  const validOrderBy = ["id", "created_at", "username"].includes(orderBy)
    ? orderBy
    : "created_at";
  const validOrder = order === "asc" || order === "desc" ? order : "desc";

  const query = `SELECT id, username, role, status, must_change_password, created_at, updated_at FROM active_users ${scopedWhere} ORDER BY ${validOrderBy} ${validOrder} LIMIT ${parsedLimit} OFFSET ${parsedOffset}`;
  const rows = await db.query(query, scopedParams);
  const users = rows.map(mapPublicUser);
  const total = (
    await db.query(`SELECT COUNT(*) as total FROM active_users ${scopedWhere}`, scopedParams)
  )[0].total;

  return { users, total, limit: parsedLimit, offset: parsedOffset };
}

async function getUserById(userId) {
  const users = await db.query(
    "SELECT id, username, role, status, must_change_password, created_at, updated_at FROM active_users WHERE id = ?",
    [userId],
  );
  if (users.length === 0) {
    throwApiError(C.USER_NOT_FOUND, "用戶不存在");
  }
  return mapPublicUser(users[0]);
}

async function createManagedUser(creator, body) {
  const { username, password, role = "user", overrides = [] } = body;

  if (!username || !password) {
    throwApiError(C.USER_CREDENTIALS_REQUIRED, "username、password 為必填欄位");
  }
  validateNewPassword(password);
  validateRole(role);

  if (creator.role !== "admin") {
    throwApiError(C.USER_FORBIDDEN_ROLE_STATUS, "只有管理員可以建立用戶");
  }
  if (!isPlatformAdminUser(creator) && role === "admin") {
    throwApiError(C.USER_FORBIDDEN_ROLE_STATUS, "只有平台管理員可以建立管理員帳號");
  }

  const existingUser = await db.query(
    "SELECT id FROM active_users WHERE username = ?",
    [username],
  );
  if (existingUser.length > 0) {
    throwApiError(C.USER_USERNAME_EXISTS, "用戶名已存在");
  }

  const passwordHash = await hashPassword(password);
  const userId = await db.transaction(async (clientQuery) => {
    const result = await clientQuery(
      "INSERT INTO users (username, password_hash, role, status) VALUES (?, ?, ?, 'active') RETURNING id",
      [username, passwordHash, role],
    );
    const id = result[0].id;
    if (role !== "admin" && Array.isArray(overrides)) {
      const sanitized = await permissionService.sanitizeOverrides(overrides);
      await permissionService.replaceUserPermissionOverrides(
        id,
        sanitized,
        clientQuery,
      );
    }
    return id;
  });
  const user = await getUserById(userId);
  return { user };
}

async function updateUser(userId, updateData, currentUser) {
  const { username, role, status } = updateData;

  const existingRows = await db.query(
    "SELECT id, role, username, status FROM active_users WHERE id = ?",
    [userId],
  );
  if (existingRows.length === 0) {
    throwApiError(C.USER_NOT_FOUND, "用戶不存在");
  }
  const targetUser = existingRows[0];
  const previousRole = targetUser.role;

  if (currentUser.role !== "admin") {
    throwApiError(C.USER_FORBIDDEN_ROLE_STATUS, "只有管理員可以修改用戶資料");
  }
  if (!isPlatformAdminUser(currentUser)) {
    if (targetUser.username === PLATFORM_ADMIN_USERNAME) {
      throwApiError(C.USER_FORBIDDEN_ROLE_STATUS, "無法修改平台管理員帳號");
    }
    if (role === "admin") {
      throwApiError(C.USER_FORBIDDEN_ROLE_STATUS, "只有平台管理員可以指派管理員角色");
    }
  }

  const updates = [];
  const params = [];

  if (username !== undefined) {
    const existing = await db.query(
      "SELECT id FROM active_users WHERE username = ? AND id != ?",
      [username, userId],
    );
    if (existing.length > 0) {
      throwApiError(C.USER_USERNAME_TAKEN, "用戶名已被使用");
    }
    updates.push("username = ?");
    params.push(username);
  }

  if (role !== undefined) {
    updates.push("role = ?");
    params.push(role);
  }
  if (status !== undefined) {
    validateStatus(status);
    updates.push("status = ?");
    params.push(status);
  }

  const roleChanged = role !== undefined && role !== previousRole;
  const revoke = roleChanged ||
    (username !== undefined && username !== targetUser.username) ||
    (status !== undefined && status !== targetUser.status);
  if (revoke) updates.push("token_version = token_version + 1");

  if (updates.length === 0) {
    return await getUserById(userId);
  }

  params.push(userId);
  await db.transaction(async (query) => {
    const rows = await query(
      `UPDATE active_users SET ${updates.join(", ")} WHERE id = ? RETURNING id`,
      params,
    );
    if (!rows.length) throwApiError(C.USER_NOT_FOUND, "用戶不存在");
    if (roleChanged) await permissionService.clearUserPermissionOverrides(userId, query);
  });
  if (revoke) disconnectUserSockets(userId);
  if (roleChanged) permissionService.invalidateUserPermissionCache(userId);

  return await getUserById(userId);
}

function assertPasswordChangeAllowed(currentUser, targetUser) {
  const isSelf = Number(currentUser.id) === Number(targetUser.id);

  if (isSelf) {
    return true;
  }

  if (currentUser.role === "admin") {
    if (isPlatformAdminUser(currentUser)) {
      return false;
    }
    if (targetUser.role === "admin") {
      throwApiError(C.USER_FORBIDDEN_PASSWORD_TARGET, "無法重設其他管理員密碼");
    }
    return false;
  }

  throwApiError(C.USER_FORBIDDEN_PASSWORD_OTHERS, "只能修改自己的密碼");
}

/**
 * 自助改密：oldPassword + newPassword
 * 管理員重設：不帶 newPassword → 核發隨機暫密並 must_change_password=true
 */
async function updatePassword(userId, oldPassword, newPassword, currentUser) {
  const users = await db.query("SELECT * FROM active_users WHERE id = ?", [userId]);
  if (users.length === 0) {
    throwApiError(C.USER_NOT_FOUND, "用戶不存在");
  }
  const targetUser = users[0];

  const isSelf = assertPasswordChangeAllowed(currentUser, targetUser);
  if (!isSelf) {
    if (newPassword !== undefined) {
      throwApiError(
        C.USER_CREDENTIALS_REQUIRED,
        "管理員重設請勿自行指定新密碼；系統將核發隨機暫密",
      );
    }

    const temporaryPassword = generateTemporaryPassword();
    await saveChangedPassword(targetUser, temporaryPassword, true);

    return {
      message: "已重設密碼；請將暫密交給使用者並請其登入後立即變更",
      temporaryPassword,
      mustChangePassword: true,
    };
  }

  validateNewPassword(newPassword);

  if (typeof oldPassword !== "string" || !oldPassword.length) {
    throwApiError(C.USER_OLD_PASSWORD_REQUIRED, "請提供舊密碼");
  }
  if (!(await verifyPassword(oldPassword, targetUser.password_hash))) {
    throwApiError(C.USER_OLD_PASSWORD_INVALID, "舊密碼不正確");
  }
  if (targetUser.must_change_password && await verifyPassword(newPassword, targetUser.password_hash)) {
    throwApiError(C.USER_PASSWORD_COMMON, "請設定與暫密不同的新密碼");
  }
  await saveChangedPassword(targetUser, newPassword, false);
  return { message: "密碼已更新", mustChangePassword: false };
}

async function saveChangedPassword(user, password, mustChangePassword) {
  const passwordHash = await hashPassword(password);
  const updated = await db.query(
    `UPDATE users
     SET password_hash = ?, must_change_password = ?, token_version = token_version + 1
     WHERE id = ? AND archived_at IS NULL AND token_version = ?
     RETURNING id`,
    [passwordHash, mustChangePassword, user.id, user.token_version],
  );
  if (!updated.length) {
    throwApiError(C.AUTH_TOKEN_REVOKED, "帳號狀態已變更，請重新操作", { statusCode: 401 });
  }
  disconnectUserSockets(user.id);
}

function disconnectUserSockets(userId) {
  require("../websocket/websocketService").getIO()?.in("user:" + userId)?.disconnectSockets(true);
}

async function deleteUser(userId, currentUser) {
  if (currentUser.role !== "admin") {
    throwApiError(C.USER_FORBIDDEN_DELETE, "只有管理員可以刪除用戶");
  }

  if (currentUser.id === userId) {
    throwApiError(C.USER_FORBIDDEN_DELETE_SELF, "不能刪除自己的帳號");
  }

  const existing = await db.query(
    "SELECT id, role, username FROM active_users WHERE id = ?",
    [userId],
  );
  if (existing.length === 0) {
    throwApiError(C.USER_NOT_FOUND, "用戶不存在");
  }
  const target = existing[0];
  if (target.username === PLATFORM_ADMIN_USERNAME) {
    throwApiError(C.USER_FORBIDDEN_DELETE, "無法刪除平台管理員帳號");
  }
  if (!isPlatformAdminUser(currentUser) && target.role === "admin") {
    throwApiError(C.USER_FORBIDDEN_DELETE, "無法刪除其他管理員帳號");
  }

  const archived = await db.query(
    "UPDATE users SET archived_at = CURRENT_TIMESTAMP, status = 'inactive', token_version = token_version + 1 WHERE id = ? AND archived_at IS NULL RETURNING id",
    [userId],
  );
  if (!archived.length) throwApiError(C.USER_NOT_FOUND, "用戶不存在");
  disconnectUserSockets(userId);

  return { message: "用戶已刪除" };
}

module.exports = {
  PLATFORM_ADMIN_USERNAME,
  isPlatformAdminUser,
  createBootstrapAdminUser,
  createManagedUser,
  loginUser,
  refreshUserSession,
  getUsers,
  getUserById,
  updateUser,
  updatePassword,
  deleteUser,
  hashPassword,
  verifyPassword,
  generateToken,
  verifyToken,
  verifyTokenVersion,
  revokeUserTokens,
  logoutUser,
};
