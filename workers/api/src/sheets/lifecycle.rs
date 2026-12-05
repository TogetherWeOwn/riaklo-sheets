use super::{storage, Workspace};
use kofra_s3::{Client, ListOptions, ListPage, WorkersTransport};
use serde::Deserialize;
use uuid::Uuid;
use worker::*;

// The web Worker timestamps the start of its fresh core authorization check.
// A closure fence outlives every admission that could precede the core revoke.
pub(super) const AUTH_SECONDS: i64 = 120;
pub(super) const AUTH_CLOCK_SKEW: i64 = 5;
const CLOSURE_GRACE: i64 = AUTH_SECONDS + 30;
const WRITE_GRACE: i64 = 15 * 60;
const RETENTION_MILLIS: u64 = 30 * 24 * 60 * 60 * 1000;
const PAGE: u16 = 20;

#[derive(Deserialize)]
struct Erasure {
    owner: String,
    token: String,
    ready_at: i64,
}

#[derive(Deserialize)]
struct Version {
    owner: String,
    revision: String,
    body_revision: Option<String>,
}

#[derive(Deserialize)]
struct Closure {
    id: String,
    sub: String,
    closed_at: i64,
}

#[derive(Deserialize)]
struct Closures {
    closures: Vec<Closure>,
}

#[derive(Deserialize)]
struct Cursor {
    token: String,
}

pub(super) fn write_deadline(req: &Request) -> Result<Option<i64>> {
    let now = (Date::now().as_millis() / 1000) as i64;
    Ok(req
        .headers()
        .get("x-write-checked-at")?
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|started| (now - AUTH_SECONDS..=now + AUTH_CLOCK_SKEW).contains(started))
        .map(|started| started + AUTH_SECONDS))
}

impl Workspace {
    pub(super) async fn reserve_write(
        &self,
        revision: Uuid,
        expected: Option<Uuid>,
        deadline: i64,
    ) -> Result<bool> {
        let result = self
            .db
            .prepare(
                "INSERT INTO retained_versions (owner, revision, expires, writing)
             SELECT ?1, ?2, unixepoch() + ?3, 1
             WHERE unixepoch() <= ?4 AND NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?1)
             AND (SELECT revision FROM sheets WHERE owner = ?1) IS ?5",
            )
            .bind(&[
                self.owner.clone().into(),
                revision.to_string().into(),
                (WRITE_GRACE as f64).into(),
                (deadline as f64).into(),
                expected.map_or(worker::wasm_bindgen::JsValue::NULL, |value| {
                    value.to_string().into()
                }),
            ])?
            .run()
            .await?;
        Ok(result.meta()?.and_then(|meta| meta.changes) == Some(1))
    }

    pub(super) fn release_write(&self, revision: &str) -> Result<D1PreparedStatement> {
        self.db
            .prepare(
                "DELETE FROM retained_versions WHERE owner = ?1 AND revision = ?2 AND writing = 1
             AND EXISTS (SELECT 1 FROM sheets WHERE owner = ?1 AND revision = ?2)",
            )
            .bind(&[self.owner.clone().into(), revision.into()])
    }

    pub(super) fn retire_write(&self, revision: &str) -> Result<D1PreparedStatement> {
        self.db
            .prepare(
                "UPDATE retained_versions SET expires = unixepoch(), writing = 0
             WHERE owner = ? AND revision = ? AND writing = 1",
            )
            .bind(&[self.owner.clone().into(), revision.into()])
    }

    pub(super) async fn delete(
        &self,
        env: &Env,
        target: Uuid,
        expected: Uuid,
        deadline: i64,
    ) -> Result<Response> {
        self.db
            .prepare(
                "INSERT INTO erasures (owner, token, ready_at, target, closing)
             SELECT owner, ?1, unixepoch(), id, 0 FROM sheets
             WHERE owner = ?2 AND id = ?3 AND revision = ?4 AND unixepoch() <= ?5
             ON CONFLICT(owner) DO NOTHING",
            )
            .bind(&[
                Uuid::new_v4().to_string().into(),
                self.owner.clone().into(),
                target.to_string().into(),
                expected.to_string().into(),
                (deadline as f64).into(),
            ])?
            .run()
            .await?;
        let Some(job) = self.db.prepare(
            "SELECT owner, token, ready_at FROM erasures WHERE owner = ? AND target = ? AND closing = 0",
        )
        .bind(&[self.owner.clone().into(), target.to_string().into()])?
        .first::<Erasure>(None).await? else {
            let owned = self.db.prepare("SELECT id FROM sheets WHERE owner = ? AND id = ?")
                .bind(&[self.owner.clone().into(), target.to_string().into()])?
                .first::<String>(Some("id")).await?;
            if owned.is_none() {
                return Response::error("Saved sheet unavailable.", 403);
            }
            return Response::error("Saved revision unavailable. Reopen the editor before deleting.", 409);
        };
        // The job is already durable. A storage error can be retried by cron.
        let store = ObjectStore::new(env)?;
        let status = if self.drain(&store, &job).await? {
            204
        } else {
            202
        };
        Ok(Response::empty()?.with_status(status))
    }

    async fn drain(&self, store: &ObjectStore, job: &Erasure) -> Result<bool> {
        if job.ready_at > (Date::now().as_millis() / 1000) as i64 {
            return Ok(false);
        }
        let prefix = format!("{}/", self.prefix);
        #[derive(Deserialize)]
        struct KnownRevision {
            revision: Option<String>,
        }
        // Metadata covers the common case. The bounded prefix readback still
        // discovers orphan keys and confirms emptiness before releasing the fence.
        let known = self.db.prepare(
            "WITH known AS (
                SELECT revision FROM sheets WHERE owner = ?1
                UNION ALL SELECT revision FROM retained_versions WHERE owner = ?1 AND writing = 0
                LIMIT ?3
             )
             SELECT known.revision FROM erasures LEFT JOIN known ON TRUE
             WHERE owner = ?1 AND token = ?2
               AND NOT EXISTS (SELECT 1 FROM retained_versions WHERE owner = ?1 AND writing = 1 AND expires > unixepoch())",
        )
        // JavaScript numbers reach D1 as REALs; SQLite accepts a whole REAL as a LIMIT.
        .bind(&[self.owner.clone().into(), job.token.clone().into(), (f64::from(PAGE) + 1.0).into()])?
        .all().await?.results::<KnownRevision>()?;
        if known.is_empty() {
            return Ok(false);
        }
        if known.len() <= usize::from(PAGE) {
            for revision in known.into_iter().filter_map(|row| row.revision) {
                // Only immutable, canonical revision keys are safe to delete
                // from this snapshot if another invocation releases the fence.
                if let Ok(id) = Uuid::parse_str(&revision) {
                    if id.to_string() == revision {
                        store.remove(&prefix, &self.key(id)).await?;
                    }
                }
            }
        }
        let page = store.list(&prefix, None).await?;
        if !page.objects.is_empty() || page.next_continuation_token.is_some() {
            // Recheck the fence after LIST before acting on discovered keys.
            let allowed = self.db.prepare(
                "SELECT token FROM erasures WHERE owner = ?1 AND token = ?2
                 AND NOT EXISTS (SELECT 1 FROM retained_versions WHERE owner = ?1 AND writing = 1 AND expires > unixepoch())",
            )
            .bind(&[self.owner.clone().into(), job.token.clone().into()])?
            .first::<String>(Some("token")).await?;
            if allowed.is_none() {
                return Ok(false);
            }
            for object in &page.objects {
                store.remove(&prefix, &object.key).await?;
            }
            if page.next_continuation_token.is_some() {
                return Ok(false);
            }
            let readback = store.list(&prefix, None).await?;
            if !readback.objects.is_empty() || readback.next_continuation_token.is_some() {
                return Ok(false);
            }
        }
        let statements = [
            "DELETE FROM sheets WHERE owner = ?1 AND EXISTS (SELECT 1 FROM erasures WHERE owner = ?1 AND token = ?2)",
            "DELETE FROM retained_versions WHERE owner = ?1 AND EXISTS (SELECT 1 FROM erasures WHERE owner = ?1 AND token = ?2)",
            "DELETE FROM revision_bodies WHERE owner = ?1 AND EXISTS (SELECT 1 FROM erasures WHERE owner = ?1 AND token = ?2)",
            "DELETE FROM admissions WHERE owner = ?1 AND EXISTS (SELECT 1 FROM erasures WHERE owner = ?1 AND token = ?2 AND closing = 1)",
            "DELETE FROM erasures WHERE owner = ?1 AND token = ?2",
        ]
        .into_iter()
        .map(|sql| self.db.prepare(sql).bind(&[self.owner.clone().into(), job.token.clone().into()]))
        .collect::<Result<Vec<_>>>()?;
        let results = self.db.batch(statements).await?;
        Ok(results[4].meta()?.and_then(|meta| meta.changes) == Some(1))
    }
}

struct ObjectStore {
    client: Client<WorkersTransport>,
    bucket: String,
}

impl ObjectStore {
    fn new(env: &Env) -> Result<Self> {
        Ok(Self {
            client: storage(env)?,
            bucket: env.var("KOFRA_BUCKET")?.to_string(),
        })
    }

    async fn list(&self, prefix: &str, token: Option<&str>) -> Result<ListPage> {
        let page = self
            .client
            .list(
                &self.bucket,
                ListOptions {
                    prefix: Some(prefix),
                    max_keys: Some(PAGE),
                    continuation_token: token,
                    ..ListOptions::default()
                },
            )
            .await
            .map_err(|_| Error::from("Storage listing failed"))?;
        if !page.common_prefixes.is_empty() || page.objects.len() > usize::from(PAGE) {
            return Err("Unexpected storage listing".into());
        }
        Ok(page)
    }

    async fn remove(&self, prefix: &str, key: &str) -> Result<()> {
        if !key
            .strip_prefix(prefix)
            .is_some_and(|suffix| !suffix.is_empty())
        {
            return Err("Storage key outside cleanup prefix".into());
        }
        match self.client.delete(&self.bucket, key).await {
            Ok(()) => Ok(()),
            Err(kofra_s3::Error::Service { status, code, .. })
                if status.as_u16() == 404 && code.as_deref() == Some("NoSuchKey") =>
            {
                Ok(())
            }
            Err(_) => Err("Storage deletion failed".into()),
        }
    }
}

async fn member_jobs(env: &Env, store: &ObjectStore) -> Result<()> {
    let db = env.d1("SHEETS_DB")?;
    let jobs = db
        .prepare(
            "SELECT owner, token, ready_at FROM erasures WHERE closing = 0
         ORDER BY ready_at, owner LIMIT 10",
        )
        .all()
        .await?
        .results::<Erasure>()?;
    let mut failed = false;
    for job in jobs {
        let ws = Workspace::for_owner(env, job.owner.clone())?;
        failed |= ws.drain(store, &job).await.is_err();
        // Rotate jobs that require another page or encountered a scoped error.
        db.prepare("UPDATE erasures SET ready_at = unixepoch() WHERE owner = ? AND token = ?")
            .bind(&[job.owner.into(), job.token.into()])?
            .run()
            .await?;
    }
    if failed {
        return Err("Member deletion needs retry".into());
    }
    Ok(())
}

async fn core_request(
    env: &Env,
    key: &str,
    endpoint: &str,
    body: Option<String>,
) -> Result<Response> {
    let headers = Headers::new();
    headers.set("authorization", &format!("Bearer {key}"))?;
    let mut init = RequestInit::new();
    init.with_headers(headers.clone())
        .with_redirect(RequestRedirect::Manual);
    if let Some(body) = body {
        headers.set("content-type", "application/x-www-form-urlencoded")?;
        init.with_headers(headers)
            .with_method(Method::Post)
            .with_body(Some(body.into()));
    }
    let request = Request::new_with_init(
        &format!("{}/api/account-closures{endpoint}", env.var("CORE_ISSUER")?),
        &init,
    )?;
    env.service("CORE_CLOSURES")?.fetch_request(request).await
}

async fn closure_jobs(env: &Env, store: &ObjectStore, request_id: Uuid) -> Result<()> {
    let key = env.secret("ACCOUNT_CLOSURE_CONSUMER_KEY")?.to_string();
    let mut response = core_request(env, &key, "", None).await?;
    if response.status_code() != 200 {
        return Err("Closure delivery unavailable".into());
    }
    let batch = response.json::<Closures>().await?.closures;
    let mut failed = false;
    for closure in batch {
        failed |= purge_closure(env, store, &key, closure, request_id)
            .await
            .is_err();
    }
    if failed {
        return Err("Account purge needs retry".into());
    }
    Ok(())
}

async fn purge_closure(
    env: &Env,
    store: &ObjectStore,
    key: &str,
    closure: Closure,
    request_id: Uuid,
) -> Result<()> {
    if closure.id.len() != 43
        || !closure
            .id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        || closure.sub.is_empty()
        || closure.sub.len() > 255
        || closure.closed_at <= 0
    {
        return Err("Invalid closure delivery".into());
    }
    let ws = Workspace::new(env, &closure.sub)?;
    let job = Erasure {
        owner: ws.owner.clone(),
        token: closure.id,
        ready_at: closure.closed_at.saturating_add(CLOSURE_GRACE),
    };
    ws.db.prepare(
        "INSERT INTO erasures (owner, token, ready_at, closing) VALUES (?, ?, ?, 1)
         ON CONFLICT(owner) DO UPDATE SET token = excluded.token, ready_at = excluded.ready_at, target = NULL, closing = 1",
    ).bind(&[job.owner.clone().into(), job.token.clone().into(), (job.ready_at as f64).into()])?.run().await?;
    if ws.drain(store, &job).await? {
        let response = core_request(env, key, "/ack", Some(format!("id={}", job.token))).await?;
        if response.status_code() != 204 {
            return Err("Closure acknowledgement failed".into());
        }
        console_log!("account_purge_acknowledged request_id={}", request_id);
    }
    Ok(())
}

async fn expire_versions(env: &Env, store: &ObjectStore, compaction_enabled: bool) -> Result<()> {
    let db = env.d1("SHEETS_DB")?;
    let prefix = Workspace::lane_prefix(env)?;
    let versions = db
        .prepare(
            "WITH due AS (
                SELECT owner, revision, compact_after AS due_at FROM retained_versions
                WHERE compact_after <= unixepoch()
                UNION ALL
                SELECT owner, revision, expires AS due_at FROM retained_versions
                WHERE expires <= unixepoch() AND compact_after IS NULL
                  AND (NOT ?1 OR saved_at IS NULL)
            )
            SELECT v.owner, v.revision, b.body_revision FROM due v
            LEFT JOIN revision_bodies b ON b.owner = v.owner AND b.revision = v.revision
            WHERE NOT EXISTS (SELECT 1 FROM sheets WHERE owner = v.owner AND revision = v.revision)
              AND NOT EXISTS (
                SELECT 1 FROM revision_bodies ref WHERE ref.owner = v.owner
                  AND ref.body_revision = v.revision AND ref.revision <> v.revision
              )
            ORDER BY due_at LIMIT 40",
        )
        .bind(&[compaction_enabled.into()])?
        .all()
        .await?
        .results::<Version>()?;
    let mut failed = false;
    for version in versions {
        let Ok(workspace) = Workspace::for_owner(env, version.owner) else {
            failed = true;
            continue;
        };
        let Some(revision) = Uuid::parse_str(&version.revision)
            .ok()
            .filter(|revision| revision.to_string() == version.revision)
        else {
            failed = true;
            continue;
        };
        // Aliases own no object. The original revision can expire physically
        // only after its last alias is gone, including aliases marked for expiry.
        let owns_object = version
            .body_revision
            .as_deref()
            .is_none_or(|key| key == version.revision);
        if owns_object
            && store
                .remove(&prefix, &workspace.key(revision))
                .await
                .is_err()
        {
            failed = true;
            continue;
        }
        let params = [workspace.owner.into(), version.revision.into()];
        let metadata = db
            .prepare("DELETE FROM revision_bodies WHERE owner = ?1 AND revision = ?2")
            .bind(&params)?;
        let version = db
            .prepare("DELETE FROM retained_versions WHERE owner = ?1 AND revision = ?2")
            .bind(&params)?;
        db.batch(vec![metadata, version]).await?;
    }
    if failed {
        return Err("Version expiry needs retry".into());
    }
    Ok(())
}

async fn sweep_orphans(env: &Env, store: &ObjectStore) -> Result<()> {
    let db = env.d1("SHEETS_DB")?;
    let prefix = Workspace::lane_prefix(env)?;
    let mut failed = false;
    // Scan one page per tick for objects from before the migration and for
    // saves whose Kofra write completed after the reservation was abandoned.
    let cursor = db
        .prepare("SELECT token FROM retention_cursor WHERE id = 1")
        .first::<Cursor>(None)
        .await?
        .map(|cursor| cursor.token);
    let page = match store.list(&prefix, cursor.as_deref()).await {
        Ok(page) => page,
        Err(problem) => {
            // Continuation tokens can expire. A new scan is safe.
            db.prepare("DELETE FROM retention_cursor WHERE id = 1")
                .run()
                .await?;
            return Err(problem);
        }
    };
    let cutoff = Date::now().as_millis().saturating_sub(RETENTION_MILLIS);
    for object in page.objects {
        let Some((owner, revision)) = object
            .key
            .strip_prefix(&prefix)
            .and_then(|key| key.split_once('/'))
        else {
            continue;
        };
        if owner.len() != 64
            || !owner.bytes().all(|b| b.is_ascii_hexdigit())
            || Uuid::parse_str(revision).is_err()
        {
            continue;
        }
        let modified = Date::new(DateInit::String(object.last_modified)).as_millis();
        if modified == 0 || modified > cutoff {
            continue;
        }
        let kept = db.prepare(
            "SELECT revision FROM sheets WHERE owner = ?1 AND revision = ?2
             UNION ALL SELECT revision FROM retained_versions WHERE owner = ?1 AND revision = ?2 LIMIT 1",
        ).bind(&[owner.into(), revision.into()])?.first::<String>(Some("revision")).await?;
        if kept.is_none() {
            failed |= store.remove(&prefix, &object.key).await.is_err();
        }
    }
    if let Some(next) = page.next_continuation_token {
        db.prepare("INSERT INTO retention_cursor VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET token = excluded.token")
            .bind(&[next.into()])?.run().await?;
    } else {
        db.prepare("DELETE FROM retention_cursor WHERE id = 1")
            .run()
            .await?;
    }
    if failed {
        return Err("Version expiry needs retry".into());
    }
    Ok(())
}

pub(super) fn enabled(env: &Env) -> bool {
    env.var("DATA_LIFECYCLE_ENABLED")
        .is_ok_and(|value| value.to_string() == "true")
}

#[event(scheduled)]
async fn scheduled(_event: ScheduledEvent, env: Env, _ctx: ScheduleContext) {
    let lifecycle = enabled(&env);
    let compact = super::versions::enabled(&env);
    if !lifecycle && !compact {
        return;
    }
    let request_id = Uuid::new_v4();
    if let Ok(store) = ObjectStore::new(&env) {
        let closures = !lifecycle || closure_jobs(&env, &store, request_id).await.is_ok();
        let members = !lifecycle || member_jobs(&env, &store).await.is_ok();
        let marking = !compact || super::versions::mark(&env).await.is_ok();
        let expiry = expire_versions(&env, &store, compact).await.is_ok();
        let orphans = !lifecycle || sweep_orphans(&env, &store).await.is_ok();
        if closures && members && marking && expiry && orphans {
            return;
        }
        console_error!(
            "cleanup_failed request_id={} closures={} member_deletes={} marking={} expiry={} orphans={}",
            request_id,
            closures,
            members,
            marking,
            expiry,
            orphans
        );
    } else {
        console_error!("cleanup_configuration_failed request_id={}", request_id);
    }
    worker::wasm_bindgen::throw_str("App data cleanup needs retry");
}
