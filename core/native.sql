-- Upgrade in a single transaction. Keep v1 facts and the original request namespace.
CREATE TABLE native_bindings (
  space_id TEXT NOT NULL, member_id TEXT NOT NULL, binding_rev INTEGER NOT NULL,
  policy_rev INTEGER NOT NULL, session_hash TEXT NOT NULL, purpose TEXT NOT NULL,
  display_name TEXT NOT NULL, expires_at TEXT NOT NULL, paused_by TEXT,
  PRIMARY KEY(space_id,member_id,binding_rev),
  FOREIGN KEY(space_id,member_id) REFERENCES grants
) STRICT;
CREATE TABLE native_turns (
  attempt_id TEXT PRIMARY KEY, action_id TEXT UNIQUE NOT NULL, client_request_id TEXT NOT NULL,
  space_id TEXT NOT NULL, member_id TEXT NOT NULL, binding_rev INTEGER NOT NULL,
  message_id TEXT NOT NULL, reply_message_id TEXT, created_at TEXT NOT NULL, state TEXT NOT NULL,
  prompt_hash TEXT NOT NULL, control TEXT, checkpoint TEXT, mixed INTEGER NOT NULL DEFAULT 0,
  amendments TEXT NOT NULL DEFAULT '[]', amendment_state TEXT, usage TEXT,
  FOREIGN KEY(space_id,member_id,binding_rev) REFERENCES native_bindings,
  FOREIGN KEY(space_id,message_id) REFERENCES messages,
  FOREIGN KEY(space_id,reply_message_id) REFERENCES messages,
  UNIQUE(space_id,message_id), UNIQUE(space_id,reply_message_id)
) STRICT;
CREATE TABLE candidates (
  attempt_id TEXT PRIMARY KEY REFERENCES native_turns, space_id TEXT NOT NULL REFERENCES spaces,
  member_id TEXT NOT NULL REFERENCES members, summary TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
PRAGMA user_version=2;
