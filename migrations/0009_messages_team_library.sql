-- Team › Direct messages: one-to-one and small group conversations, plus channels anyone can start.
-- Channels are open (anyone can find and join) or private (members add people). They are not tied to divisions.
CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('direct', 'channel')),
  name TEXT NOT NULL DEFAULT '',                     -- channels only
  about TEXT NOT NULL DEFAULT '',                    -- channels only
  private INTEGER NOT NULL DEFAULT 0,                -- channels: 1 = only people who are added
  dm_key TEXT UNIQUE,                                -- direct: the members' ids, sorted, so each group has one conversation
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  last_message_at TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE chat_members (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id),
  joined_at TEXT NOT NULL,
  last_read_id INTEGER NOT NULL DEFAULT 0,           -- the newest message this person has seen
  PRIMARY KEY (chat_id, member_id)
);
CREATE INDEX chat_members_member ON chat_members (member_id);

-- ver increases on every new, edited or removed message, so screens can fetch just what changed.
CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  member_id TEXT REFERENCES members(id),
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  edited_at TEXT,
  deleted_at TEXT,
  ver INTEGER NOT NULL
);
CREATE INDEX chat_messages_chat ON chat_messages (chat_id, id);
CREATE INDEX chat_messages_ver ON chat_messages (chat_id, ver);

-- The earlier wording of edited or removed messages, kept for the firm's records (not shown in Momentum).
CREATE TABLE chat_message_history (
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  change TEXT NOT NULL CHECK (change IN ('edited', 'removed')),
  changed_at TEXT NOT NULL
);

CREATE TABLE chat_files (
  id TEXT PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL
);
CREATE INDEX chat_files_message ON chat_files (message_id);

-- Team › Team documents and Letterhead & logos: open to everyone; administrators add and change them.
-- Each item is an uploaded file, a Box link, or both.
CREATE TABLE team_docs (
  id TEXT PRIMARY KEY,
  section TEXT NOT NULL CHECK (section IN ('handbook', 'policies', 'documents', 'brand')),
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',                     -- Letterhead & logos: Letterhead, Logo, ...
  division TEXT NOT NULL DEFAULT '',                 -- Letterhead & logos: which business ('' = Momentum / general)
  description TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  file_name TEXT,
  content_type TEXT,
  size INTEGER,
  data BLOB,
  created_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id),
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX team_docs_section ON team_docs (section, title);

-- Staff directory: contact details each person keeps up to date in My profile.
ALTER TABLE members ADD COLUMN phone TEXT NOT NULL DEFAULT '';
ALTER TABLE members ADD COLUMN mobile TEXT NOT NULL DEFAULT '';
ALTER TABLE members ADD COLUMN about TEXT NOT NULL DEFAULT '';
