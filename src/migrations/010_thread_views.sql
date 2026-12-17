-- Unique thread views: one row per thread per person, so refreshing a thread does not add views.
-- A signed-in member is 'm:<member id>'; a visitor is 'd:<the browser's device id>'.
-- Safe to run more than once. Counts recorded before this change stay as they are.
CREATE TABLE IF NOT EXISTS forum_thread_views (
  thread_id  uuid NOT NULL REFERENCES forum_threads(id) ON DELETE CASCADE,
  viewer     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, viewer)
);
