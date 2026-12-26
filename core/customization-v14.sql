-- Layered customization. Scope columns are empty strings outside their layer, so the primary key is total and portable.
CREATE TABLE IF NOT EXISTS customization_settings (
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('global','platform','member','room')),
  scope_platform TEXT NOT NULL DEFAULT '',
  scope_member TEXT NOT NULL DEFAULT '',
  scope_space TEXT NOT NULL DEFAULT '',
  key TEXT NOT NULL,
  value TEXT NOT NULL CHECK(json_valid(value)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY(scope_kind,scope_platform,scope_member,scope_space,key)
) STRICT;
PRAGMA user_version=14;
