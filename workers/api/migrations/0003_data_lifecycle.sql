CREATE TABLE erasures (
    owner TEXT PRIMARY KEY NOT NULL,
    token TEXT NOT NULL,
    ready_at INTEGER NOT NULL,
    target TEXT,
    closing INTEGER NOT NULL CHECK (closing IN (0, 1))
) STRICT;
CREATE INDEX erasures_pending ON erasures (closing, ready_at, owner);

CREATE TABLE retained_versions (
    owner TEXT NOT NULL,
    revision TEXT NOT NULL,
    expires INTEGER NOT NULL,
    writing INTEGER NOT NULL CHECK (writing IN (0, 1)),
    PRIMARY KEY (owner, revision)
) STRICT;
CREATE INDEX retained_versions_expiry ON retained_versions (expires);

CREATE TRIGGER retain_superseded_version AFTER UPDATE OF revision ON sheets
WHEN OLD.revision <> NEW.revision
BEGIN
    INSERT INTO retained_versions (owner, revision, expires, writing)
    VALUES (OLD.owner, OLD.revision, unixepoch() + 30 * 24 * 60 * 60, 0);
END;

CREATE TABLE retention_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    token TEXT NOT NULL
) STRICT;
