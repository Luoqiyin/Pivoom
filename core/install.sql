CREATE TABLE IF NOT EXISTS preferences(
  id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, saved TEXT NOT NULL CHECK(json_valid(saved))
) STRICT;
INSERT OR IGNORE INTO preferences VALUES(1,1,'{}');
CREATE TABLE IF NOT EXISTS member_names(
  member_id TEXT PRIMARY KEY REFERENCES members, default_name TEXT NOT NULL
) STRICT;
-- Private registration. No access tokens, client capabilities or launch arguments.
CREATE TABLE IF NOT EXISTS connections(
  space_id TEXT NOT NULL,member_id TEXT NOT NULL,binding_rev INTEGER NOT NULL,
  config TEXT NOT NULL CHECK(json_valid(config)),enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(space_id,member_id),
  FOREIGN KEY(space_id,member_id,binding_rev) REFERENCES native_bindings
) STRICT;
PRAGMA user_version=8;
