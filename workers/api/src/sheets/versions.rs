use super::lifecycle::{AUTH_CLOCK_SKEW, AUTH_SECONDS};
use super::{storage, Head, Workspace};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use worker::*;

const OWNER_PAGE: u32 = 20;
const REVISION_PAGE: u32 = 40;
// The head itself counts as one of the eight most recent saves.
const RECENT_HISTORY: u32 = 7;

const OWNERS: &str = "SELECT owner FROM sheets
    WHERE owner > COALESCE((SELECT owner FROM revision_compaction_cursor WHERE id = 1), '')
    ORDER BY owner LIMIT ?1";

// Mark in D1 before touching Kofra. The mark immediately closes admission for
// restores. A restore admitted before marking can reserve its new save only
// until its write authorization expires, including allowed clock skew.
const READ_GRACE: i64 = AUTH_SECONDS + AUTH_CLOCK_SKEW + 1;
const MARK: &str = "WITH ranked AS (
        SELECT v.rowid AS version_row,
            ROW_NUMBER() OVER (PARTITION BY v.owner ORDER BY v.rowid DESC) AS recent,
            v.saved_at / 3600 AS hour,
            ROW_NUMBER() OVER (
                PARTITION BY v.owner, v.saved_at / 3600 ORDER BY v.rowid DESC
            ) AS hourly,
            v.saved_at / 86400 AS day,
            ROW_NUMBER() OVER (
                PARTITION BY v.owner, v.saved_at / 86400 ORDER BY v.rowid DESC
            ) AS daily
        FROM retained_versions v
        JOIN sheets h ON h.owner = v.owner AND h.revision <> v.revision
        WHERE v.owner IN (OWNER_PAGE_SQL)
          AND v.saved_at IS NOT NULL AND v.writing = 0 AND v.compact_after IS NULL
          AND NOT EXISTS (SELECT 1 FROM erasures e WHERE e.owner = v.owner)
    )
    UPDATE retained_versions SET compact_after = unixepoch() + ?4
    WHERE rowid IN (
        SELECT version_row FROM ranked
        WHERE recent > ?2
          AND NOT (hour >= unixepoch() / 3600 - 47 AND hourly = 1)
          AND NOT (day >= unixepoch() / 86400 - 29 AND daily = 1)
        ORDER BY version_row LIMIT ?3
    )";

// The retained_versions_history partial index returns rows in rowid order, so
// the first page stops after 100 rows instead of sorting the member's history.
const HISTORY: &str = "SELECT revision, saved_at FROM retained_versions
    WHERE owner = ?1 AND saved_at IS NOT NULL AND writing = 0 AND compact_after IS NULL
      AND EXISTS (SELECT 1 FROM sheets WHERE owner = ?1 AND id = ?2)
      AND NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?1)
    ORDER BY rowid DESC LIMIT 100";

#[derive(Deserialize, Serialize)]
struct Version {
    revision: Uuid,
    saved_at: i64,
}

#[derive(Serialize)]
struct History {
    head: Head,
    versions: Vec<Version>,
}

pub(super) fn enabled(env: &Env) -> bool {
    env.var("REVISION_COMPACTION_ENABLED")
        .is_ok_and(|value| value.to_string() == "true")
}

pub(super) async fn mark(env: &Env) -> Result<()> {
    let db = env.d1("SHEETS_DB")?;
    let mark = db.prepare(MARK.replace("OWNER_PAGE_SQL", OWNERS)).bind(&[
        OWNER_PAGE.into(),
        RECENT_HISTORY.into(),
        REVISION_PAGE.into(),
        (READ_GRACE as f64).into(),
    ])?;
    let advance = db
        .prepare(format!(
            "INSERT INTO revision_compaction_cursor VALUES (1, COALESCE((SELECT MAX(owner) FROM ({OWNERS})), ''))
             ON CONFLICT(id) DO UPDATE SET owner = excluded.owner"
        ))
        .bind(&[OWNER_PAGE.into()])?;
    db.batch(vec![mark, advance]).await?;
    Ok(())
}

pub(super) async fn route(
    workspace: &Workspace,
    req: &Request,
    env: &Env,
    head: Option<Head>,
) -> Result<Response> {
    if !enabled(env) {
        return Response::error("Version history is unavailable.", 404);
    }
    let Some(head) = head else {
        return Response::error("Saved sheet unavailable.", 404);
    };
    match req.method() {
        Method::Get => {
            let versions = workspace
                .db
                .prepare(HISTORY)
                .bind(&[workspace.owner.clone().into(), head.id.to_string().into()])?
                .all()
                .await?
                .results()?;
            Response::from_json(&History { head, versions })
        }
        Method::Post => {
            let Some(deadline) = super::lifecycle::write_deadline(req)? else {
                return Response::error("Reload version history before restoring.", 409);
            };
            let expected = req
                .headers()
                .get("if-match")?
                .and_then(|value| Uuid::parse_str(&value).ok());
            if expected != Some(head.revision) {
                return Response::error("A newer revision exists.", 409);
            }
            let Some(revision) = req
                .headers()
                .get("x-restore-revision")?
                .and_then(|value| Uuid::parse_str(&value).ok())
            else {
                return Response::error("Select a saved version.", 400);
            };
            let available = workspace.db.prepare(
                "SELECT revision FROM retained_versions
                 WHERE owner = ?1 AND revision = ?2 AND saved_at IS NOT NULL AND writing = 0 AND compact_after IS NULL
                   AND EXISTS (SELECT 1 FROM sheets WHERE owner = ?1 AND id = ?3)
                   AND NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?1)",
            ).bind(&[workspace.owner.clone().into(), revision.to_string().into(), head.id.to_string().into()])?
                .first::<String>(Some("revision")).await?;
            if available.is_none() {
                return Response::error("That version is no longer available.", 404);
            }
            let body = match storage(env)?
                .get(
                    &env.var("KOFRA_BUCKET")?.to_string(),
                    &workspace.key(revision),
                )
                .await
            {
                Ok(object) => object.body,
                Err(kofra_s3::Error::Service { status, code, .. })
                    if status.as_u16() == 404 && code.as_deref() == Some("NoSuchKey") =>
                {
                    return Response::error("That version is no longer available.", 404);
                }
                Err(_) => return Err("Saved version unavailable".into()),
            };
            // Restore by copying into a fresh revision. A superseded key can
            // never become the head again, even if a cleanup is in flight.
            workspace.save(env, Some(head), body, deadline).await
        }
        _ => Response::error("Method not allowed.", 405),
    }
}
