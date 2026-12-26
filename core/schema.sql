-- The entire P0 schema is installed in the same transaction as the optional import.
CREATE TABLE members (
  member_id TEXT PRIMARY KEY, display_name TEXT NOT NULL
) STRICT;
CREATE TABLE spaces (
  space_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('lobby','direct','room')),
  title TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  peer_id TEXT UNIQUE REFERENCES members, parent_space_id TEXT REFERENCES spaces,
  CHECK((kind='direct') = (peer_id IS NOT NULL)),
  CHECK((kind='lobby') = (space_id='lobby'))
) STRICT;
CREATE TABLE grants (
  space_id TEXT NOT NULL REFERENCES spaces, member_id TEXT NOT NULL REFERENCES members,
  can_read INTEGER NOT NULL CHECK(can_read IN (0,1)),
  can_write INTEGER NOT NULL CHECK(can_write BETWEEN 0 AND can_read),
  revision INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(space_id,member_id)
) STRICT;
CREATE TABLE requests (
  space_id TEXT NOT NULL REFERENCES spaces, principal TEXT NOT NULL REFERENCES members,
  client_request_id TEXT NOT NULL, kind TEXT NOT NULL, digest TEXT NOT NULL,
  result_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(principal,client_request_id),
  UNIQUE(space_id,principal,client_request_id)
) STRICT;
CREATE TABLE messages (
  space_id TEXT NOT NULL REFERENCES spaces, message_id TEXT NOT NULL, thread_id TEXT,
  client_request_id TEXT, author_id TEXT NOT NULL REFERENCES members,
  author_name TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL,
  reply_to_message_id TEXT, mentions TEXT NOT NULL CHECK(json_valid(mentions)),
  status TEXT NOT NULL CHECK(status IN ('local_only','imported')),
  PRIMARY KEY(space_id,message_id),
  FOREIGN KEY(space_id,author_id,client_request_id)
    REFERENCES requests(space_id,principal,client_request_id),
  FOREIGN KEY(space_id,reply_to_message_id) REFERENCES messages(space_id,message_id)
    DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE readers (
  space_id TEXT NOT NULL, message_id TEXT NOT NULL, member_id TEXT NOT NULL,
  PRIMARY KEY(space_id,message_id,member_id),
  FOREIGN KEY(space_id,message_id) REFERENCES messages,
  FOREIGN KEY(space_id,member_id) REFERENCES grants
) STRICT;
CREATE TABLE sources (
  space_id TEXT NOT NULL, message_id TEXT NOT NULL, source_id TEXT NOT NULL,
  PRIMARY KEY(space_id,message_id,source_id),
  FOREIGN KEY(space_id,message_id) REFERENCES messages,
  FOREIGN KEY(space_id,source_id) REFERENCES messages DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE tasks (
  space_id TEXT NOT NULL REFERENCES spaces, task_id TEXT NOT NULL, thread_id TEXT,
  client_request_id TEXT NOT NULL, author_id TEXT NOT NULL, title TEXT NOT NULL,
  created_at TEXT NOT NULL, status TEXT NOT NULL,
  PRIMARY KEY(space_id,task_id),
  FOREIGN KEY(space_id,author_id,client_request_id)
    REFERENCES requests(space_id,principal,client_request_id)
) STRICT;
CREATE TABLE receipts (
  seq INTEGER PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces,
  kind TEXT NOT NULL, subject_id TEXT NOT NULL, created_at TEXT NOT NULL,
  detail TEXT NOT NULL CHECK(json_valid(detail))
) STRICT;
CREATE TRIGGER immutable_receipt BEFORE UPDATE ON receipts BEGIN
  SELECT RAISE(ABORT,'append_only');
END;
CREATE TRIGGER keep_receipt BEFORE DELETE ON receipts BEGIN
  SELECT RAISE(ABORT,'append_only');
END;
-- Exact v1 source is retained for local audit only. Never use it as a current grant or binding.
CREATE TABLE imports (
  space_id TEXT PRIMARY KEY REFERENCES spaces, source_hash TEXT NOT NULL UNIQUE,
  document TEXT NOT NULL CHECK(json_valid(document))
) STRICT;
PRAGMA application_id=1347833165;
PRAGMA user_version=1;
