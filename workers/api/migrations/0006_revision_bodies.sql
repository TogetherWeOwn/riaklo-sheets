-- Metadata is keyed by the logical revision. Existing rows and raw objects need no backfill.
CREATE TABLE revision_bodies (
    owner TEXT NOT NULL,
    revision TEXT NOT NULL,
    digest TEXT NOT NULL,
    body_revision TEXT NOT NULL,
    PRIMARY KEY (owner, revision)
) STRICT;

CREATE INDEX revision_bodies_digest ON revision_bodies (owner, digest);
CREATE INDEX revision_bodies_storage ON revision_bodies (owner, body_revision);
