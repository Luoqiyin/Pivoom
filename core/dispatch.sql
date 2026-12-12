ALTER TABLE native_bindings ADD COLUMN tier TEXT NOT NULL DEFAULT 'limited'
  CHECK(tier IN ('observe','limited','trusted','full'));
UPDATE native_bindings SET tier='full' WHERE highest=1;
ALTER TABLE native_bindings DROP COLUMN highest;
ALTER TABLE native_bindings ADD COLUMN platform TEXT NOT NULL DEFAULT 'agy';
-- The same source message may now anchor one attempt per recipient.
ALTER TABLE candidates RENAME TO prior_candidates;
ALTER TABLE native_turns RENAME TO prior_turns;
CREATE TABLE native_turns (
  attempt_id TEXT PRIMARY KEY, action_id TEXT UNIQUE NOT NULL, client_request_id TEXT NOT NULL,
  space_id TEXT NOT NULL, member_id TEXT NOT NULL, binding_rev INTEGER NOT NULL,
  message_id TEXT NOT NULL, reply_message_id TEXT, created_at TEXT NOT NULL, state TEXT NOT NULL,
  prompt_hash TEXT NOT NULL, control TEXT, checkpoint TEXT, mixed INTEGER NOT NULL DEFAULT 0,
  amendments TEXT NOT NULL DEFAULT '[]', amendment_state TEXT, usage TEXT, reason TEXT,
  inputs TEXT NOT NULL DEFAULT '[]',
  FOREIGN KEY(space_id,member_id,binding_rev) REFERENCES native_bindings,
  FOREIGN KEY(space_id,message_id) REFERENCES messages,
  FOREIGN KEY(space_id,reply_message_id) REFERENCES messages,
  UNIQUE(space_id,message_id,member_id), UNIQUE(space_id,reply_message_id)
) STRICT;
INSERT INTO native_turns SELECT *, '[]' FROM prior_turns ORDER BY rowid;
CREATE TABLE candidates (
  attempt_id TEXT PRIMARY KEY REFERENCES native_turns, space_id TEXT NOT NULL REFERENCES spaces,
  member_id TEXT NOT NULL REFERENCES members, summary TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
INSERT INTO candidates SELECT * FROM prior_candidates;
DROP TABLE prior_candidates;
DROP TABLE prior_turns;
ALTER TABLE messages ADD COLUMN posted INTEGER NOT NULL DEFAULT 0;
CREATE TABLE deliveries (
  space_id TEXT NOT NULL, message_id TEXT NOT NULL, member_id TEXT NOT NULL,
  binding_rev INTEGER NOT NULL, policy_rev INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('full','summary','duty')),
  state TEXT NOT NULL DEFAULT 'queued', attempt_id TEXT REFERENCES native_turns,
  created_ms INTEGER NOT NULL, due_ms INTEGER, batch TEXT,
  PRIMARY KEY(space_id,message_id,member_id),
  FOREIGN KEY(space_id,message_id) REFERENCES messages,
  FOREIGN KEY(space_id,member_id,binding_rev) REFERENCES native_bindings
) STRICT;
CREATE INDEX dispatch_queue ON deliveries(space_id,member_id,state,due_ms);
CREATE INDEX delivery_attempt ON deliveries(attempt_id);
PRAGMA user_version=5;
