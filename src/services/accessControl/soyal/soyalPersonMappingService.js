/**
 * soyal_person_mappings：UserAddress ↔ person（一般卡直寫／CSV 共用）
 */

const allocateUserAddress = async (query, deviceId, personId) => {
  const existing = await query(
    `SELECT user_address FROM soyal_person_mappings
     WHERE device_id = ? AND person_id = ? LIMIT 1`,
    [deviceId, personId],
  );
  if (existing?.[0]?.user_address != null) {
    return Number(existing[0].user_address);
  }
  const maxRows = await query(
    `SELECT COALESCE(MAX(user_address), 0)::int AS max_addr
     FROM soyal_person_mappings WHERE device_id = ?`,
    [deviceId],
  );
  let next = Math.max(1, Number(maxRows?.[0]?.max_addr) + 1);
  // 避開常見訪客槽高位；一般卡自 1 遞增
  while (next >= 9000 && next <= 9999) next += 1;
  await query(
    `INSERT INTO soyal_person_mappings (device_id, user_address, person_id)
     VALUES (?, ?, ?)
     ON CONFLICT (device_id, user_address) DO UPDATE
       SET person_id = EXCLUDED.person_id, updated_at = CURRENT_TIMESTAMP`,
    [deviceId, next, personId],
  );
  return next;
};

const listMappingsForDevice = async (query, deviceId) => {
  const rows = await query(
    `SELECT m.device_id, m.user_address, m.person_id, p.employee_no
     FROM soyal_person_mappings m
     LEFT JOIN persons p ON p.id = m.person_id
     WHERE m.device_id = ?
     ORDER BY m.user_address ASC`,
    [deviceId],
  );
  return rows || [];
};

const deleteMapping = async (query, deviceId, userAddress) => {
  await query(
    `DELETE FROM soyal_person_mappings
     WHERE device_id = ? AND user_address = ?`,
    [deviceId, userAddress],
  );
};

module.exports = {
  allocateUserAddress,
  listMappingsForDevice,
  deleteMapping,
};
