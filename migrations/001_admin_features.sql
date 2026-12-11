-- ============================================================
-- Migration: Admin Features for AuditProRx Community Forum
-- Run this on the PRODUCTION database BEFORE deploying the
-- updated backend code, or the app will crash.
-- ============================================================
-- Database: auditprorx_live_data (or whatever the production DB is named)
-- Date: 2026-12-12
-- ============================================================

-- 1. Add edited_at column to forum_threads
--    Required by: thread edit endpoint, thread listing queries
ALTER TABLE forum_threads
  ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ DEFAULT NULL;


-- 2. Create OTP table for admin login
--    Required by: admin authentication (OTP verification flow)
CREATE TABLE IF NOT EXISTS forum_admin_otps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id UUID NOT NULL REFERENCES forum_members(id),
  code_hash TEXT NOT NULL,
  attempts INT DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now()
);


-- 3. Create admin activity log table
--    Required by: admin panel Activity Log tab
CREATE TABLE IF NOT EXISTS forum_admin_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NOT NULL REFERENCES forum_members(id),
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail JSONB,
  created_at TIMESTAMPTZ DEFAULT now()
);


-- 4. Create reports table
--    Required by: admin panel Reports tab, thread reporting feature
CREATE TABLE IF NOT EXISTS forum_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id UUID NOT NULL REFERENCES forum_members(id),
  thread_id UUID NOT NULL REFERENCES forum_threads(id),
  reason TEXT NOT NULL,
  status TEXT DEFAULT 'open',
  resolved_by UUID REFERENCES forum_members(id),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(reporter_id, thread_id)
);


-- ============================================================
-- ENVIRONMENT VARIABLE (must be set in production .env)
-- ============================================================
-- RESEND_API_KEY=re_xxxxxxxxxxxx
--
-- This key is required for sending OTP emails to admins.
-- Without it, OTP codes will only be logged to the server
-- console (dev mode) and admin login emails will NOT be sent.
--
-- Get the key from: https://resend.com/api-keys
-- Add it to the production .env file on the server.
-- ============================================================


-- ============================================================
-- VERIFICATION: Run after migration to confirm all objects exist
-- ============================================================
-- SELECT column_name FROM information_schema.columns
--   WHERE table_name = 'forum_threads' AND column_name = 'edited_at';
--
-- SELECT table_name FROM information_schema.tables
--   WHERE table_name IN ('forum_admin_otps', 'forum_admin_log', 'forum_reports');
-- ============================================================
