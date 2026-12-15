-- Admin tables and changes. Safe to run more than once.

-- Reports: members flag threads for admin review.
CREATE TABLE IF NOT EXISTS forum_reports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id uuid NOT NULL REFERENCES forum_members(id) ON DELETE CASCADE ON UPDATE CASCADE,
  thread_id   uuid NOT NULL REFERENCES forum_threads(id) ON DELETE CASCADE,
  reason      text NOT NULL CHECK (reason IN ('phi', 'spam', 'harassment', 'other')),
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'actioned')),
  resolved_by uuid REFERENCES forum_members(id) ON UPDATE CASCADE,
  resolved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS forum_reports_one_open_per_member_idx
  ON forum_reports (reporter_id, thread_id) WHERE status = 'open';

CREATE INDEX IF NOT EXISTS forum_reports_status_created_idx
  ON forum_reports (status, created_at DESC);

-- Activity log: every admin action is recorded.
CREATE TABLE IF NOT EXISTS forum_admin_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id    uuid NOT NULL REFERENCES forum_members(id) ON UPDATE CASCADE,
  action      text NOT NULL,
  target_type text NOT NULL CHECK (target_type IN ('thread', 'comment', 'report', 'member', 'category')),
  target_id   uuid NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS forum_admin_log_created_idx
  ON forum_admin_log (created_at DESC);

-- OTPs for admin two-step sign-in. The forum's own table; AuditProRx's email_otps is not used.
CREATE TABLE IF NOT EXISTS forum_admin_otps (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id  uuid NOT NULL REFERENCES forum_members(id) ON DELETE CASCADE ON UPDATE CASCADE,
  code_hash  text NOT NULL,
  attempts   int NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS forum_admin_otps_member_created_idx
  ON forum_admin_otps (member_id, created_at DESC);

-- Add edited_at to threads (NULL until an admin edits the thread).
ALTER TABLE forum_threads ADD COLUMN IF NOT EXISTS edited_at timestamptz;

-- Seed the How To category if it does not exist yet.
INSERT INTO forum_categories (slug, name, description, members_only, admin_post_only, sort_order)
VALUES ('how-to', 'How To', 'Guides and tutorials from the AuditProRx team.', true, true, 0)
ON CONFLICT (slug) DO NOTHING;
