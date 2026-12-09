// Writes one row to forum_admin_log inside the caller's transaction.
// `client` must be a pg client with an open BEGIN.
export async function logAdmin(client, req, action, targetType, targetId, detail = {}) {
  await client.query(
    `INSERT INTO forum_admin_log (admin_id, action, target_type, target_id, detail)
     VALUES ($1, $2, $3, $4, $5)`,
    [req.user.id, action, targetType, targetId, detail]
  );
}
