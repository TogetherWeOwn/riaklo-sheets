-- Version history reads the newest 100 confirmed versions of one member.
-- Index entries keep rowid order per owner, so the page needs no sort and
-- stops at its limit.
CREATE INDEX retained_versions_history ON retained_versions (owner)
WHERE saved_at IS NOT NULL AND writing = 0 AND compact_after IS NULL;
