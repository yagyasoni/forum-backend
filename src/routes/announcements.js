import { Router } from "express";
import sanitizeHtml from "sanitize-html";
import { pool } from "../config/db.js";
import { requireMember } from "../middleware/auth.js";

const router = Router();
router.use(requireMember);

// publishing_posts may use integer or UUID ids; accept both safely.
const SAFE_ID = /^[\w-]{1,64}$/;
const PAGE_SIZE = 20;
const EXCERPT_LENGTH = 180;

// Allow headings, lists, links, bold, italic and images from AuditProRx's own storage.
const SANITIZE_OPTS = {
  allowedTags: ["h1", "h2", "h3", "h4", "p", "br", "strong", "em", "u", "ul", "ol", "li", "a", "img"],
  allowedAttributes: {
    a: ["href"],
    img: ["src", "alt", "width", "height"],
  },
  allowedSchemes: ["https"],
};

function plainExcerpt(html) {
  const stripped = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (stripped.length <= EXCERPT_LENGTH) return stripped;
  return stripped.slice(0, EXCERPT_LENGTH).replace(/&[a-z#0-9]{0,6}$/i, "").trimEnd() + "…";
}

// GET /api/announcements — all published, newest first, paged
router.get("/", async (req, res) => {
  const page = Math.max(1, Math.min(1000, parseInt(req.query.page) || 1));

  const [list, count] = await Promise.all([
    pool.query(
      `SELECT id, title, category, content, created_at, updated_at
       FROM publishing_posts
       WHERE status = 'Published'
       ORDER BY created_at DESC
       LIMIT $1 OFFSET $2`,
      [PAGE_SIZE, (page - 1) * PAGE_SIZE]
    ),
    pool.query(`SELECT count(*)::int AS total FROM publishing_posts WHERE status = 'Published'`),
  ]);

  res.json({
    items: list.rows.map((r) => ({
      id: r.id,
      title: r.title,
      category: r.category,
      excerpt: plainExcerpt(r.content || ""),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
    page,
    pageSize: PAGE_SIZE,
    total: count.rows[0].total,
    hasMore: page * PAGE_SIZE < count.rows[0].total,
  });
});

// GET /api/announcements/:id — one published announcement with sanitized content
router.get("/:id", async (req, res) => {
  const { id } = req.params;
  if (!SAFE_ID.test(id)) return res.status(404).json({ error: "Announcement not found" });

  const { rows } = await pool.query(
    `SELECT id, title, category, content, created_at, updated_at
     FROM publishing_posts
     WHERE id = $1 AND status = 'Published'`,
    [id]
  );

  if (rows.length === 0) return res.status(404).json({ error: "Announcement not found" });

  const r = rows[0];
  res.json({
    id: r.id,
    title: r.title,
    category: r.category,
    content: sanitizeHtml(r.content || "", SANITIZE_OPTS),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });
});

export default router;
