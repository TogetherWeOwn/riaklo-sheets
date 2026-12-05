-- Only confirmed versions have a save timestamp. Earlier confirmed
-- versions have their supersession time, the only timestamp recorded for them.
ALTER TABLE retained_versions ADD COLUMN saved_at INTEGER;
ALTER TABLE retained_versions ADD COLUMN compact_after INTEGER;

UPDATE retained_versions
SET saved_at = expires - 30 * 24 * 60 * 60
WHERE writing = 0 AND expires > unixepoch();

DROP TRIGGER retain_superseded_version;
CREATE TRIGGER retain_superseded_version AFTER UPDATE OF revision ON sheets
WHEN OLD.revision <> NEW.revision
BEGIN
    INSERT INTO retained_versions (owner, revision, expires, writing, saved_at)
    VALUES (OLD.owner, OLD.revision, unixepoch() + 30 * 24 * 60 * 60, 0,
            unixepoch(OLD.saved_at));
END;

CREATE INDEX retained_versions_compact_due ON retained_versions (compact_after)
WHERE compact_after IS NOT NULL;

CREATE TABLE revision_compaction_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL
) STRICT;
