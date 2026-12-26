-- 6A: desktop conversations live in the same member session pool; user assignment is a separate durable directive.
-- Column additions are applied by storage.mts only when absent, so a downgraded/upgraded test database is idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS session_pool_desktop_conversation
  ON session_pool(platform,session_hash) WHERE domain='desktop';
CREATE TABLE IF NOT EXISTS session_spaces (
  session_key TEXT NOT NULL REFERENCES session_pool(session_key),
  space_id TEXT NOT NULL REFERENCES spaces,
  used_at TEXT NOT NULL,
  PRIMARY KEY(session_key,space_id)
) STRICT;
CREATE TABLE IF NOT EXISTS session_assignments (
  space_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  session_key TEXT NOT NULL REFERENCES session_pool(session_key),
  locked INTEGER NOT NULL CHECK(locked IN (0,1)),
  assignment_rev INTEGER NOT NULL CHECK(assignment_rev>0),
  set_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(space_id,member_id),
  FOREIGN KEY(space_id,member_id) REFERENCES grants(space_id,member_id)
) STRICT;
PRAGMA user_version=13;
