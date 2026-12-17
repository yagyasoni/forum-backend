import { Router } from "express";
import sanitizeHtml from "sanitize-html";
import { pool } from "../config/db.js";
import { requireAdmin } from "../middleware/auth.js";
import { logAdmin } from "../sql/adminLog.js";
import { authorColumns, authorJoin, mapAuthor } from "../sql/author.js";
import { mapThreadRow, parsePage, threadColumns, threadFrom } from "../sql/threads.js";

const router = Router();
router.use(requireAdmin);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIN_PAGE_SIZE = 20;

const SANITIZE_OPTS = {
  allowedTags: ["p", "br", "strong", "em", "u", "ul", "ol", "li", "a"],
  allowedAttributes: { a: ["href"] },
};

let filter;
async function getFilter() {
  if (!filter) {
    const { Filter } = await import("bad-words");
    filter = new Filter();
  }
  return filter;
}

function checkProfanity(f, ...texts) {
  for (const text of texts) {
    if (text && f.isProfane(text)) {
      return f.clean(text).match(/\*+/)?.[0] ? text.split(" ").find((w) => f.isProfane(w)) : null;
    }
  }
  return null;
}

function validateUuid(id, res) {
  if (!UUID_RE.test(id)) { res.status(404).json({ error: "Not found" }); return false; }
  return true;
}

// ─── Threads ────────────────────────────────────────────────────────────────

// PUT /api/admin/threads/:id — edit title, body, category or image
router.put("/threads/:id", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const { title, body, categorySlug, imageUrl } = req.body ?? {};
  if (!title && !body && !categorySlug && imageUrl === undefined)
    return res.status(400).json({ error: "Nothing to update." });

  if (title !== undefined && (title.length < 1 || title.length > 150))
    return res.status(400).json({ error: "Title must be 1–150 characters." });
  if (body !== undefined && (body.length < 1 || body.length > 20000))
    return res.status(400).json({ error: "Body must be 1–20,000 characters." });

  const f = await getFilter();
  const badWord = checkProfanity(f, title, body);
  if (badWord) return res.status(400).json({ error: "profanity", word: badWord });

  const bucket = process.env.AWS_S3_BUCKET;
  const cdn = process.env.AWS_CLOUDFRONT_URL;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: existing } = await client.query(
      `SELECT t.id, t.title, t.body, t.category_id, t.image_url,
              c.name AS category_name, ${authorColumns("t")}
       FROM forum_threads t
       JOIN forum_categories c ON c.id = t.category_id
       ${authorJoin("t")}
       WHERE t.id = $1 FOR UPDATE OF t`,
      [id]
    );
    if (existing.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Thread not found" });
    }
    const old = existing[0];

    let resolvedCategoryId;
    if (categorySlug) {
      const { rows: catRows } = await client.query(`SELECT id FROM forum_categories WHERE slug = $1`, [categorySlug]);
      if (catRows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Category not found." });
      }
      resolvedCategoryId = catRows[0].id;
    }

    const sets = [];
    const params = [];
    let n = 0;

    if (title !== undefined) { n++; sets.push(`title = $${n}`); params.push(title.trim()); }
    if (body !== undefined) { n++; sets.push(`body = $${n}`); params.push(sanitizeHtml(body, SANITIZE_OPTS)); }
    if (resolvedCategoryId !== undefined) { n++; sets.push(`category_id = $${n}`); params.push(resolvedCategoryId); }
    if (imageUrl !== undefined) {
      const isS3Url = imageUrl && bucket && imageUrl.startsWith(`https://${bucket}.s3.`);
      const isCdnUrl = imageUrl && cdn && imageUrl.startsWith(cdn.replace(/\/+$/, ""));
      const cleanImageUrl = (isS3Url || isCdnUrl) ? imageUrl : null;
      n++; sets.push(`image_url = $${n}`); params.push(cleanImageUrl);
    }

    sets.push(`edited_at = now()`);
    n++; params.push(id);

    await client.query(
      `UPDATE forum_threads SET ${sets.join(", ")} WHERE id = $${n}`,
      params
    );

    const changed = [];
    if (title !== undefined && title.trim() !== old.title) changed.push("title");
    if (body !== undefined) changed.push("body");
    if (resolvedCategoryId !== undefined && resolvedCategoryId !== old.category_id) changed.push("category");
    if (imageUrl !== undefined) changed.push("image");

    await logAdmin(client, req, "thread.edit", "thread", id, {
      oldTitle: old.title,
      newTitle: title !== undefined ? title.trim() : old.title,
      changed,
    });

    await client.query("COMMIT");

    // Return the full thread row (with body and editedAt) so the frontend can update in place.
    const { rows: full } = await pool.query(
      `SELECT ${threadColumns}, t.body ${threadFrom} AND t.id = $1`,
      [id]
    );
    const row = full[0];
    res.json({ ...mapThreadRow(row), body: row.body });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// PUT /api/admin/threads/:id/pin
router.put("/threads/:id/pin", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const { pinned } = req.body ?? {};
  if (typeof pinned !== "boolean") return res.status(400).json({ error: "pinned (boolean) required." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT id, title, is_pinned FROM forum_threads WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (rows.length === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Thread not found" }); }

    if (rows[0].is_pinned !== pinned) {
      await client.query(`UPDATE forum_threads SET is_pinned = $1 WHERE id = $2`, [pinned, id]);
      await logAdmin(client, req, pinned ? "thread.pin" : "thread.unpin", "thread", id, { title: rows[0].title });
    }

    await client.query("COMMIT");

    const { rows: updated } = await pool.query(
      `SELECT id, title, is_pinned, is_locked, is_deleted, edited_at, created_at FROM forum_threads WHERE id = $1`, [id]
    );
    res.json(updated[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// PUT /api/admin/threads/:id/lock
router.put("/threads/:id/lock", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const { locked } = req.body ?? {};
  if (typeof locked !== "boolean") return res.status(400).json({ error: "locked (boolean) required." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT id, title, is_locked FROM forum_threads WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (rows.length === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Thread not found" }); }

    if (rows[0].is_locked !== locked) {
      await client.query(`UPDATE forum_threads SET is_locked = $1 WHERE id = $2`, [locked, id]);
      await logAdmin(client, req, locked ? "thread.lock" : "thread.unlock", "thread", id, { title: rows[0].title });
    }

    await client.query("COMMIT");

    const { rows: updated } = await pool.query(
      `SELECT id, title, is_pinned, is_locked, is_deleted, edited_at, created_at FROM forum_threads WHERE id = $1`, [id]
    );
    res.json(updated[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// DELETE /api/admin/threads/:id — soft delete
router.delete("/threads/:id", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT t.id, t.title, t.is_deleted, ${authorColumns("t")}
       FROM forum_threads t ${authorJoin("t")}
       WHERE t.id = $1 FOR UPDATE OF t`,
      [id]
    );
    if (rows.length === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Thread not found" }); }

    if (!rows[0].is_deleted) {
      await client.query(`UPDATE forum_threads SET is_deleted = true WHERE id = $1`, [id]);

      // Close all open reports on this thread.
      await client.query(
        `UPDATE forum_reports SET status = 'actioned', resolved_by = $1, resolved_at = now()
         WHERE thread_id = $2 AND status = 'open'`,
        [req.user.id, id]
      );

      await logAdmin(client, req, "thread.delete", "thread", id, {
        title: rows[0].title,
        authorUsername: rows[0].author_username,
      });
    }

    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// POST /api/admin/threads/:id/restore
router.post("/threads/:id/restore", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT t.id, t.title, t.is_deleted, ${authorColumns("t")}
       FROM forum_threads t ${authorJoin("t")}
       WHERE t.id = $1 FOR UPDATE OF t`,
      [id]
    );
    if (rows.length === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Thread not found" }); }

    if (rows[0].is_deleted) {
      await client.query(`UPDATE forum_threads SET is_deleted = false WHERE id = $1`, [id]);
      await logAdmin(client, req, "thread.restore", "thread", id, {
        title: rows[0].title,
        authorUsername: rows[0].author_username,
      });
    }

    await client.query("COMMIT");

    const { rows: updated } = await pool.query(
      `SELECT id, title, is_pinned, is_locked, is_deleted, edited_at, created_at FROM forum_threads WHERE id = $1`, [id]
    );
    res.json(updated[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// GET /api/admin/threads?deleted=true — deleted threads, paged
router.get("/threads", async (req, res) => {
  if (req.query.deleted !== "true") return res.status(400).json({ error: "Use ?deleted=true" });

  const page = parsePage(req.query.page);

  const [list, count] = await Promise.all([
    pool.query(
      `SELECT t.id, t.title, t.image_url, t.is_pinned, t.is_locked, t.view_count, t.comment_count,
              t.like_count, t.created_at, t.edited_at,
              c.slug AS category_slug, c.name AS category_name,
              ${authorColumns("t")}
       FROM forum_threads t
       JOIN forum_categories c ON c.id = t.category_id
       ${authorJoin("t")}
       WHERE t.is_deleted = true
       ORDER BY t.updated_at DESC, t.id
       LIMIT $1 OFFSET $2`,
      [ADMIN_PAGE_SIZE, (page - 1) * ADMIN_PAGE_SIZE]
    ),
    pool.query(`SELECT count(*)::int AS total FROM forum_threads WHERE is_deleted = true`),
  ]);

  res.json({
    items: list.rows.map((r) => ({
      id: r.id,
      title: r.title,
      imageUrl: r.image_url,
      isPinned: r.is_pinned,
      isLocked: r.is_locked,
      viewCount: r.view_count,
      commentCount: r.comment_count,
      likeCount: r.like_count,
      category: { slug: r.category_slug, name: r.category_name },
      author: mapAuthor(r),
      editedAt: r.edited_at ?? null,
      createdAt: r.created_at,
    })),
    page,
    pageSize: ADMIN_PAGE_SIZE,
    total: count.rows[0].total,
    hasMore: page * ADMIN_PAGE_SIZE < count.rows[0].total,
  });
});

// ─── Comments ───────────────────────────────────────────────────────────────

// DELETE /api/admin/comments/:id — soft delete, decrement comment_count
router.delete("/comments/:id", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT cm.id, cm.thread_id, cm.is_deleted, cm.body,
              t.title AS thread_title, ${authorColumns("cm")}
       FROM forum_comments cm
       JOIN forum_threads t ON t.id = cm.thread_id
       ${authorJoin("cm")}
       WHERE cm.id = $1 FOR UPDATE OF cm`,
      [id]
    );
    if (rows.length === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Comment not found" }); }

    if (!rows[0].is_deleted) {
      await client.query(`UPDATE forum_comments SET is_deleted = true WHERE id = $1`, [id]);
      await client.query(
        `UPDATE forum_threads SET comment_count = GREATEST(0, comment_count - 1) WHERE id = $1`,
        [rows[0].thread_id]
      );
      await logAdmin(client, req, "comment.delete", "comment", id, {
        threadTitle: rows[0].thread_title,
        authorUsername: rows[0].author_username,
        excerpt: (rows[0].body ?? "").slice(0, 120),
      });
    }

    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// POST /api/admin/comments/:id/restore
router.post("/comments/:id/restore", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT cm.id, cm.thread_id, cm.is_deleted, cm.body,
              t.title AS thread_title, ${authorColumns("cm")}
       FROM forum_comments cm
       JOIN forum_threads t ON t.id = cm.thread_id
       ${authorJoin("cm")}
       WHERE cm.id = $1 FOR UPDATE OF cm`,
      [id]
    );
    if (rows.length === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Comment not found" }); }

    if (rows[0].is_deleted) {
      await client.query(`UPDATE forum_comments SET is_deleted = false WHERE id = $1`, [id]);
      await client.query(
        `UPDATE forum_threads SET comment_count = comment_count + 1 WHERE id = $1`,
        [rows[0].thread_id]
      );
      await logAdmin(client, req, "comment.restore", "comment", id, {
        threadTitle: rows[0].thread_title,
        authorUsername: rows[0].author_username,
        excerpt: (rows[0].body ?? "").slice(0, 120),
      });
    }

    await client.query("COMMIT");

    const { rows: updated } = await pool.query(
      `SELECT id, thread_id, body, is_deleted, like_count, created_at FROM forum_comments WHERE id = $1`, [id]
    );
    res.json(updated[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// ─── Reports ────────────────────────────────────────────────────────────────

// GET /api/admin/reports?status= — list reports, default open
router.get("/reports", async (req, res) => {
  const status = req.query.status || "open";
  if (!["open", "dismissed", "actioned"].includes(status))
    return res.status(400).json({ error: "status must be open, dismissed, or actioned" });

  const page = parsePage(req.query.page);

  const [list, count] = await Promise.all([
    pool.query(
      `SELECT r.id, r.reason, r.status, r.created_at, r.resolved_at,
              t.id AS thread_id, t.title AS thread_title,
              fp_reporter.username AS reporter_username,
              (SELECT count(*)::int FROM forum_reports r2
               WHERE r2.thread_id = r.thread_id AND r2.status = 'open') AS open_count
       FROM forum_reports r
       JOIN forum_threads t ON t.id = r.thread_id
       LEFT JOIN forum_profiles fp_reporter ON fp_reporter.user_id = r.reporter_id
       WHERE r.status = $1
       ORDER BY r.created_at DESC
       LIMIT $2 OFFSET $3`,
      [status, ADMIN_PAGE_SIZE, (page - 1) * ADMIN_PAGE_SIZE]
    ),
    pool.query(`SELECT count(*)::int AS total FROM forum_reports WHERE status = $1`, [status]),
  ]);

  res.json({
    items: list.rows.map((r) => ({
      id: r.id,
      reason: r.reason,
      status: r.status,
      threadId: r.thread_id,
      threadTitle: r.thread_title,
      reporter: r.reporter_username,
      openCount: r.open_count,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
    })),
    page,
    pageSize: ADMIN_PAGE_SIZE,
    total: count.rows[0].total,
    hasMore: page * ADMIN_PAGE_SIZE < count.rows[0].total,
  });
});

// PUT /api/admin/reports/:id — dismiss or delete_content
router.put("/reports/:id", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const { action } = req.body ?? {};
  if (action !== "dismiss" && action !== "delete_content")
    return res.status(400).json({ error: "action must be dismiss or delete_content" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT r.id, r.thread_id, r.reason, r.status, t.title AS thread_title
       FROM forum_reports r
       JOIN forum_threads t ON t.id = r.thread_id
       WHERE r.id = $1 FOR UPDATE OF r`,
      [id]
    );
    if (rows.length === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Report not found" }); }
    if (rows[0].status !== "open") { await client.query("ROLLBACK"); return res.status(400).json({ error: "Report already resolved" }); }

    const report = rows[0];

    if (action === "dismiss") {
      await client.query(
        `UPDATE forum_reports SET status = 'dismissed', resolved_by = $1, resolved_at = now() WHERE id = $2`,
        [req.user.id, id]
      );
      await logAdmin(client, req, "report.dismiss", "report", id, {
        threadTitle: report.thread_title,
        reason: report.reason,
      });
    } else {
      // delete_content: soft-delete the thread and close every open report on it.
      await client.query(`UPDATE forum_threads SET is_deleted = true WHERE id = $1`, [report.thread_id]);
      await client.query(
        `UPDATE forum_reports SET status = 'actioned', resolved_by = $1, resolved_at = now()
         WHERE thread_id = $2 AND status = 'open'`,
        [req.user.id, report.thread_id]
      );
      await logAdmin(client, req, "report.action", "report", id, {
        threadTitle: report.thread_title,
        reason: report.reason,
      });
    }

    await client.query("COMMIT");

    const { rows: updated } = await pool.query(
      `SELECT id, reason, status, resolved_at, created_at FROM forum_reports WHERE id = $1`, [id]
    );
    res.json(updated[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// ─── Members ────────────────────────────────────────────────────────────────

// GET /api/admin/members?q=&page=
router.get("/members", async (req, res) => {
  const page = parsePage(req.query.page);
  const search = (req.query.q ?? "").trim();

  const where = search
    ? `WHERE lower(fp.username) LIKE '%' || lower($1) || '%'`
    : "";
  const baseParams = search ? [search] : [];
  const n = baseParams.length;

  const [list, count] = await Promise.all([
    pool.query(
      `SELECT m.id, m.status, m.created_at AS joined_at,
              fp.username, fp.role,
              u.role AS user_role,
              (SELECT count(*)::int FROM forum_threads t WHERE t.author_id = m.id AND NOT t.is_deleted) AS thread_count,
              (SELECT count(*)::int FROM forum_comments c WHERE c.author_id = m.id AND NOT c.is_deleted) AS comment_count
       FROM forum_members m
       LEFT JOIN forum_profiles fp ON fp.user_id = m.id
       LEFT JOIN users u ON u.id = m.user_id
       ${where}
       ORDER BY m.created_at DESC
       LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...baseParams, ADMIN_PAGE_SIZE, (page - 1) * ADMIN_PAGE_SIZE]
    ),
    pool.query(
      `SELECT count(*)::int AS total
       FROM forum_members m
       LEFT JOIN forum_profiles fp ON fp.user_id = m.id
       ${where}`,
      baseParams
    ),
  ]);

  res.json({
    items: list.rows.map((r) => ({
      id: r.id,
      username: r.username,
      role: r.role,
      status: r.status,
      admin: r.user_role === "admin",
      joinedAt: r.joined_at,
      threadCount: r.thread_count,
      commentCount: r.comment_count,
    })),
    page,
    pageSize: ADMIN_PAGE_SIZE,
    total: count.rows[0].total,
    hasMore: page * ADMIN_PAGE_SIZE < count.rows[0].total,
  });
});

// PUT /api/admin/members/:id/status — block / unblock
router.put("/members/:id/status", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const { status } = req.body ?? {};
  if (status !== "active" && status !== "inactive")
    return res.status(400).json({ error: "status must be active or inactive" });

  // Cannot block self.
  if (id === req.user.id)
    return res.status(400).json({ error: "You cannot block yourself." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT m.id, m.status, fp.username, u.role AS user_role
       FROM forum_members m
       LEFT JOIN forum_profiles fp ON fp.user_id = m.id
       LEFT JOIN users u ON u.id = m.user_id
       WHERE m.id = $1 FOR UPDATE OF m`,
      [id]
    );
    if (rows.length === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Member not found" }); }

    // Cannot block another admin.
    if (rows[0].user_role === "admin")
      return res.status(400).json({ error: "You cannot block another admin." });

    if (rows[0].status !== status) {
      await client.query(`UPDATE forum_members SET status = $1 WHERE id = $2`, [status, id]);
      const action = status === "inactive" ? "member.block" : "member.unblock";
      await logAdmin(client, req, action, "member", id, {
        username: rows[0].username,
      });
    }

    await client.query("COMMIT");

    const { rows: updated } = await pool.query(
      `SELECT m.id, m.status, m.created_at AS joined_at,
              fp.username, fp.role,
              u.role AS user_role,
              (SELECT count(*)::int FROM forum_threads t WHERE t.author_id = m.id AND NOT t.is_deleted) AS thread_count,
              (SELECT count(*)::int FROM forum_comments c WHERE c.author_id = m.id AND NOT c.is_deleted) AS comment_count
       FROM forum_members m
       LEFT JOIN forum_profiles fp ON fp.user_id = m.id
       LEFT JOIN users u ON u.id = m.user_id
       WHERE m.id = $1`,
      [id]
    );
    const r = updated[0];
    res.json({
      id: r.id,
      username: r.username,
      role: r.role,
      status: r.status,
      admin: r.user_role === "admin",
      joinedAt: r.joined_at,
      threadCount: r.thread_count,
      commentCount: r.comment_count,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// ─── Categories ─────────────────────────────────────────────────────────────

// GET /api/admin/categories — all categories with flags, order, thread count
router.get("/categories", async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.slug, c.name, c.description, c.sort_order,
            c.members_only, c.admin_post_only, c.created_at,
            (SELECT count(*)::int FROM forum_threads t WHERE t.category_id = c.id AND NOT t.is_deleted) AS thread_count
     FROM forum_categories c
     ORDER BY c.sort_order, c.name`
  );

  res.json(rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    sortOrder: r.sort_order,
    membersOnly: r.members_only,
    adminPostOnly: r.admin_post_only,
    threadCount: r.thread_count,
    createdAt: r.created_at,
  })));
});

// POST /api/admin/categories — create
function nameToSlug(name) {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

router.post("/categories", async (req, res) => {
  const { name, description, membersOnly, adminPostOnly } = req.body ?? {};

  if (!name || !name.trim()) return res.status(400).json({ error: "A category name is required." });
  const slug = nameToSlug(name);
  if (!slug) return res.status(400).json({ error: "The name must contain at least one letter or digit." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rowCount: nameExists } = await client.query(
      `SELECT 1 FROM forum_categories WHERE lower(name) = lower($1)`,
      [name.trim()]
    );
    if (nameExists) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "A category with that name already exists." });
    }

    const { rows } = await client.query(
      `INSERT INTO forum_categories (slug, name, description, members_only, admin_post_only)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, slug, name, description, members_only, admin_post_only, sort_order, created_at`,
      [slug, name.trim(), (description ?? "").trim(), !!membersOnly, !!adminPostOnly]
    );

    await logAdmin(client, req, "category.create", "category", rows[0].id, {
      name: rows[0].name,
    });

    await client.query("COMMIT");
    res.status(201).json({
      id: rows[0].id,
      slug: rows[0].slug,
      name: rows[0].name,
      description: rows[0].description,
      sortOrder: rows[0].sort_order,
      membersOnly: rows[0].members_only,
      adminPostOnly: rows[0].admin_post_only,
      threadCount: 0,
      createdAt: rows[0].created_at,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") return res.status(409).json({ error: "A category with that name already exists." });
    throw err;
  } finally {
    client.release();
  }
});

// PUT /api/admin/categories/order — reorder (must be before :id so Express doesn't match "order" as a UUID)
router.put("/categories/order", async (req, res) => {
  const { ids } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => UUID_RE.test(id)))
    return res.status(400).json({ error: "ids must be a non-empty array of UUIDs" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (let i = 0; i < ids.length; i++) {
      await client.query(`UPDATE forum_categories SET sort_order = $1 WHERE id = $2`, [i, ids[i]]);
    }

    await logAdmin(client, req, "category.reorder", "category", ids[0], {
      order: ids,
    });

    await client.query("COMMIT");

    const { rows } = await pool.query(
      `SELECT c.id, c.slug, c.name, c.description, c.sort_order, c.members_only, c.admin_post_only, c.created_at,
              (SELECT count(*)::int FROM forum_threads t WHERE t.category_id = c.id AND NOT t.is_deleted) AS thread_count
       FROM forum_categories c ORDER BY c.sort_order, c.name`
    );
    res.json(rows.map((r) => ({
      id: r.id, slug: r.slug, name: r.name, description: r.description,
      sortOrder: r.sort_order, membersOnly: r.members_only,
      adminPostOnly: r.admin_post_only, threadCount: r.thread_count,
      createdAt: r.created_at,
    })));
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// PUT /api/admin/categories/:id — update (slug cannot change)
router.put("/categories/:id", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const { name, description, membersOnly, adminPostOnly } = req.body ?? {};

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: existing } = await client.query(
      `SELECT id, name, description, members_only, admin_post_only FROM forum_categories WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (existing.length === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Category not found" }); }

    const old = existing[0];
    const sets = [];
    const params = [];
    let n = 0;
    const changed = [];

    if (name !== undefined && name.trim() !== old.name) {
      n++; sets.push(`name = $${n}`); params.push(name.trim()); changed.push("name");
    }
    if (description !== undefined && description.trim() !== old.description) {
      n++; sets.push(`description = $${n}`); params.push(description.trim()); changed.push("description");
    }
    if (membersOnly !== undefined && !!membersOnly !== old.members_only) {
      n++; sets.push(`members_only = $${n}`); params.push(!!membersOnly); changed.push("membersOnly");
    }
    if (adminPostOnly !== undefined && !!adminPostOnly !== old.admin_post_only) {
      n++; sets.push(`admin_post_only = $${n}`); params.push(!!adminPostOnly); changed.push("adminPostOnly");
    }

    if (sets.length === 0) {
      await client.query("ROLLBACK");
      const { rows } = await pool.query(
        `SELECT c.id, c.slug, c.name, c.description, c.members_only, c.admin_post_only, c.sort_order, c.created_at,
                (SELECT count(*)::int FROM forum_threads t WHERE t.category_id = c.id AND NOT t.is_deleted) AS thread_count
         FROM forum_categories c WHERE c.id = $1`, [id]
      );
      return res.json({
        id: rows[0].id, slug: rows[0].slug, name: rows[0].name, description: rows[0].description,
        sortOrder: rows[0].sort_order, membersOnly: rows[0].members_only,
        adminPostOnly: rows[0].admin_post_only, threadCount: rows[0].thread_count, createdAt: rows[0].created_at,
      });
    }

    n++; params.push(id);
    await client.query(
      `UPDATE forum_categories SET ${sets.join(", ")} WHERE id = $${n}`,
      params
    );

    await logAdmin(client, req, "category.update", "category", id, {
      name: name !== undefined ? name.trim() : old.name,
      changed,
    });

    await client.query("COMMIT");

    const { rows } = await pool.query(
      `SELECT c.id, c.slug, c.name, c.description, c.members_only, c.admin_post_only, c.sort_order, c.created_at,
              (SELECT count(*)::int FROM forum_threads t WHERE t.category_id = c.id AND NOT t.is_deleted) AS thread_count
       FROM forum_categories c WHERE c.id = $1`, [id]
    );
    res.json({
      id: rows[0].id, slug: rows[0].slug, name: rows[0].name, description: rows[0].description,
      sortOrder: rows[0].sort_order, membersOnly: rows[0].members_only,
      adminPostOnly: rows[0].admin_post_only, threadCount: rows[0].thread_count, createdAt: rows[0].created_at,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// DELETE /api/admin/categories/:id — only an empty category. Every thread needs a category, so
// threads have to be moved first (Edit on the thread). Deleted threads count too: they can still be
// restored. How To cannot be deleted; admin-only posting is built around it.
router.delete("/categories/:id", async (req, res) => {
  const { id } = req.params;
  if (!validateUuid(id, res)) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT c.id, c.slug, c.name,
              (SELECT count(*)::int FROM forum_threads t WHERE t.category_id = c.id AND NOT t.is_deleted) AS live,
              (SELECT count(*)::int FROM forum_threads t WHERE t.category_id = c.id AND t.is_deleted) AS deleted
       FROM forum_categories c WHERE c.id = $1 FOR UPDATE OF c`,
      [id]
    );
    const category = rows[0];
    let refusal = null;
    if (!category) refusal = [404, "Category not found"];
    else if (category.slug === "how-to") refusal = [400, "How To cannot be deleted."];
    else if (category.live > 0)
      refusal = [409, `Move its ${category.live} ${category.live === 1 ? "thread" : "threads"} to another category first.`];
    else if (category.deleted > 0)
      refusal = [409, `It still holds ${category.deleted} deleted ${category.deleted === 1 ? "thread" : "threads"} (Admin, Deleted). Restore and move them first.`];
    if (refusal) {
      await client.query("ROLLBACK");
      return res.status(refusal[0]).json({ error: refusal[1] });
    }

    // Members who picked it as a favorite simply stop having it.
    await client.query(
      `UPDATE forum_profiles SET favorite_category_ids = array_remove(favorite_category_ids, $1::uuid)
       WHERE $1::uuid = ANY(favorite_category_ids)`,
      [id]
    );
    await client.query(`DELETE FROM forum_categories WHERE id = $1`, [id]);
    await logAdmin(client, req, "category.delete", "category", id, { name: category.name });

    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// ─── Activity Log ───────────────────────────────────────────────────────────

// GET /api/admin/log?page=&action=&admin=
router.get("/log", async (req, res) => {
  const page = parsePage(req.query.page);

  const conditions = [];
  const params = [];
  let n = 0;

  if (req.query.action) {
    n++; conditions.push(`(l.action = $${n} OR l.action LIKE $${n} || '.%')`); params.push(req.query.action);
  }
  if (req.query.admin && UUID_RE.test(req.query.admin)) {
    n++; conditions.push(`l.admin_id = $${n}`); params.push(req.query.admin);
  }

  const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";

  const [list, count] = await Promise.all([
    pool.query(
      `SELECT l.id, l.action, l.target_type, l.target_id, l.detail, l.created_at,
              fp.username AS admin_username
       FROM forum_admin_log l
       LEFT JOIN forum_profiles fp ON fp.user_id = l.admin_id
       ${where}
       ORDER BY l.created_at DESC
       LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...params, ADMIN_PAGE_SIZE, (page - 1) * ADMIN_PAGE_SIZE]
    ),
    pool.query(
      `SELECT count(*)::int AS total FROM forum_admin_log l ${where}`,
      params
    ),
  ]);

  res.json({
    items: list.rows.map((r) => ({
      id: r.id,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      detail: r.detail,
      admin: r.admin_username,
      createdAt: r.created_at,
    })),
    page,
    pageSize: ADMIN_PAGE_SIZE,
    total: count.rows[0].total,
    hasMore: page * ADMIN_PAGE_SIZE < count.rows[0].total,
  });
});

export default router;
