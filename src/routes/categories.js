import { Router } from "express";
import { pool } from "../config/db.js";

const router = Router();

// GET /api/categories
// Visitors: public categories only. Members: all categories including members-only.
router.get("/", async (req, res) => {
  const membersOnlyFilter = req.user ? "" : "WHERE NOT c.members_only";

  const { rows } = await pool.query(`
    SELECT c.id, c.slug, c.name, c.description, c.members_only, c.admin_post_only,
      (SELECT count(*)::int FROM forum_threads t WHERE t.category_id = c.id AND NOT t.is_deleted) AS thread_count
    FROM forum_categories c
    ${membersOnlyFilter}
    ORDER BY c.sort_order, c.name`);

  res.json(
    rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description,
      threadCount: r.thread_count,
      membersOnly: r.members_only,
      adminPostOnly: r.admin_post_only,
    }))
  );
});

export default router;
