CREATE TABLE sheets_with_ids (
    id TEXT PRIMARY KEY NOT NULL,
    owner TEXT UNIQUE NOT NULL,
    revision TEXT NOT NULL,
    saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

-- Existing revisions are UUIDs. Use each once to assign an ID without
-- changing its owner, revision, or snapshot key.
INSERT INTO sheets_with_ids (id, owner, revision, saved_at)
SELECT revision, owner, revision, saved_at FROM sheets;
DROP TABLE sheets;
ALTER TABLE sheets_with_ids RENAME TO sheets;
