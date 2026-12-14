-- Preserve attempt IDs and row order. Only a pure selection may precede execution.
CREATE TABLE turns_v12 (
  attempt_id TEXT PRIMARY KEY, action_id TEXT UNIQUE NOT NULL, client_request_id TEXT NOT NULL,
  space_id TEXT NOT NULL, member_id TEXT NOT NULL, binding_rev INTEGER NOT NULL,
  message_id TEXT NOT NULL, reply_message_id TEXT, created_at TEXT NOT NULL, state TEXT NOT NULL,
  prompt_hash TEXT NOT NULL, control TEXT, checkpoint TEXT, mixed INTEGER NOT NULL DEFAULT 0,
  amendments TEXT NOT NULL DEFAULT '[]', amendment_state TEXT, usage TEXT, reason TEXT,
  inputs TEXT NOT NULL DEFAULT '[]',
  FOREIGN KEY(space_id,member_id,binding_rev) REFERENCES native_bindings,
  FOREIGN KEY(space_id,message_id) REFERENCES messages,
  FOREIGN KEY(space_id,reply_message_id) REFERENCES messages,
  UNIQUE(space_id,reply_message_id)
) STRICT;
INSERT INTO turns_v12 SELECT * FROM native_turns ORDER BY rowid;
DROP TABLE native_turns;
ALTER TABLE turns_v12 RENAME TO native_turns;
CREATE UNIQUE INDEX single_execution ON native_turns(space_id,message_id,member_id) WHERE state<>'selected';
CREATE TABLE IF NOT EXISTS session_pool (
  session_key TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members, platform TEXT NOT NULL,
  session_hash TEXT NOT NULL, session_ref TEXT NOT NULL, cwd TEXT NOT NULL, origin TEXT NOT NULL,
  title TEXT, created_at TEXT, last_used TEXT, external_state TEXT, purpose TEXT, progress TEXT, next TEXT,
  access TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  UNIQUE(member_id,platform,session_hash)
) STRICT;
CREATE TABLE IF NOT EXISTS session_choices (
  space_id TEXT NOT NULL, member_id TEXT NOT NULL, target TEXT, purpose TEXT, reason TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, created_at TEXT NOT NULL, message_id TEXT,
  PRIMARY KEY(space_id,member_id), FOREIGN KEY(space_id,member_id) REFERENCES grants
) STRICT;
PRAGMA user_version=12;
