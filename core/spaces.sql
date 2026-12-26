CREATE TABLE IF NOT EXISTS room_info (
  space_id TEXT PRIMARY KEY REFERENCES spaces, summary TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK(visibility IN ('members','all')),
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','archived')),
  paused_by TEXT REFERENCES members, created_by TEXT NOT NULL REFERENCES members,
  pinned INTEGER NOT NULL DEFAULT 0, quiet INTEGER NOT NULL,
  source_space TEXT, source_message TEXT,
  FOREIGN KEY(source_space,source_message) REFERENCES messages
) STRICT;
CREATE INDEX IF NOT EXISTS room_source ON room_info(source_space,source_message);
CREATE TABLE IF NOT EXISTS room_people (
  space_id TEXT NOT NULL REFERENCES room_info, member_id TEXT NOT NULL REFERENCES members,
  role TEXT NOT NULL CHECK(role IN ('invited','joined')),
  PRIMARY KEY(space_id,member_id)
) STRICT;
CREATE TABLE IF NOT EXISTS room_posts (
  space_id TEXT NOT NULL REFERENCES room_info, message_id TEXT NOT NULL,
  PRIMARY KEY(space_id,message_id), FOREIGN KEY(space_id,message_id) REFERENCES messages
) STRICT;
CREATE TABLE IF NOT EXISTS read_marks (
  space_id TEXT NOT NULL, member_id TEXT NOT NULL, message_id TEXT NOT NULL,
  PRIMARY KEY(space_id,member_id), FOREIGN KEY(space_id,message_id) REFERENCES messages,
  FOREIGN KEY(space_id,member_id) REFERENCES grants
) STRICT;
CREATE INDEX IF NOT EXISTS source_targets ON sources(space_id,source_id);
CREATE INDEX IF NOT EXISTS message_order ON messages(space_id);
PRAGMA user_version=7;
