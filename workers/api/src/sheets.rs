mod lifecycle;
mod revisions;
mod versions;

use kofra_s3::{Client, Credentials, WorkersTransport};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use suite_core::edge_security::{LOCKED_CSP, RESPONSE_HEADERS};
use uuid::Uuid;
use wasm_bindgen::prelude::*;
use worker::*;

const MAX_BODY_BYTES: usize = 128 * 1024;

#[derive(Deserialize, Serialize)]
struct Head {
    id: Uuid,
    revision: Uuid,
    #[serde(skip_serializing)]
    digest: Option<String>,
    #[serde(skip_serializing)]
    body_revision: Option<Uuid>,
}

enum SaveKind {
    Edit,
    Restore,
}

#[derive(Deserialize, Serialize)]
struct Sheet {
    id: Uuid,
    revision: Uuid,
    body: String,
}

struct Workspace {
    owner: String,
    prefix: String,
    db: D1Database,
}

impl Workspace {
    fn new(env: &Env, subject: &str) -> Result<Self> {
        let issuer = env.var("CORE_ISSUER")?.to_string();
        let mut digest = Sha256::new();
        digest.update(issuer.as_bytes());
        digest.update([0]);
        digest.update(subject.as_bytes());
        Self::for_owner(env, format!("{:x}", digest.finalize()))
    }

    fn lane_prefix(env: &Env) -> Result<String> {
        let lane = env.var("TEST_LANE")?.to_string();
        if !lane.starts_with("sheets")
            || lane.len() > 32
            || !lane
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        {
            return Err("Invalid lane".into());
        }
        Ok(format!("lanes/{lane}/sheets/"))
    }

    fn for_owner(env: &Env, owner: String) -> Result<Self> {
        if owner.len() != 64 || !owner.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Invalid owner scope".into());
        }
        Ok(Self {
            prefix: format!("{}{owner}", Self::lane_prefix(env)?),
            owner,
            db: env.d1("SHEETS_DB")?,
        })
    }

    fn key(&self, revision: Uuid) -> String {
        format!("{}/{revision}", self.prefix)
    }

    async fn admission(&self, method: Method) -> Result<Response> {
        let owner = self.owner.clone();
        let lookup = match method {
            Method::Post => {
                self.db
                    .prepare("INSERT INTO admissions (owner) SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?1 AND closing = 1) ON CONFLICT DO NOTHING")
                    .bind(&[owner.clone().into()])?
                    .run()
                    .await?;
                "SELECT owner FROM admissions WHERE owner = ?1 AND NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?1 AND closing = 1)"
            }
            // Saved work may predate admission, including writes during a rolling deploy.
            Method::Get => "SELECT owner FROM admissions WHERE owner = ?1 UNION ALL SELECT owner FROM sheets WHERE owner = ?1 LIMIT 1",
            _ => return Response::error("Method not allowed.", 405),
        };
        let row = self
            .db
            .prepare(lookup)
            .bind(&[owner.into()])?
            .first::<String>(Some("owner"))
            .await?;
        if row.is_some() {
            Ok(Response::empty()?.with_status(204))
        } else if method == Method::Post {
            Response::error("Account is closing.", 409)
        } else {
            Response::error("Sign-ups are paused.", 403)
        }
    }

    async fn head(&self) -> Result<Option<Head>> {
        self.db
            .prepare(
                "SELECT h.id, h.revision, b.digest, b.body_revision FROM sheets h
             LEFT JOIN revision_bodies b ON b.owner = h.owner AND b.revision = h.revision
             WHERE h.owner = ?1 AND NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?1)",
            )
            .bind(&[self.owner.clone().into()])?
            .first(None)
            .await
    }

    async fn read(&self, env: &Env, head: Head) -> Result<Response> {
        let bytes = self
            .fetch_body(env, head.body_revision.unwrap_or(head.revision))
            .await?
            .ok_or_else(|| Error::from("Sheet body unavailable"))?;
        let body = String::from_utf8(bytes).map_err(|_| Error::from("Invalid sheet encoding"))?;
        let Head { id, revision, .. } = head;
        let mut response = Response::from_json(&Sheet { id, revision, body })?;
        if versions::enabled(env) {
            response.headers_mut().set("x-version-history", "true")?;
        }
        Ok(response)
    }

    async fn save(
        &self,
        env: &Env,
        // Present only when the caller already read the head. The expected
        // revision is always enforced inside the reservation and the commit.
        head: Option<Head>,
        expected: Option<Uuid>,
        body: Vec<u8>,
        deadline: i64,
        kind: SaveKind,
    ) -> Result<Response> {
        let revision = Uuid::new_v4();
        let digest = revisions::enabled(env).then(|| format!("{:x}", Sha256::digest(&body)));
        if let Some((head, digest)) = head.as_ref().zip(digest.as_deref()) {
            if matches!(kind, SaveKind::Edit) && self.unchanged(env, head, digest, &body).await {
                return self.confirm_unchanged(head, deadline).await;
            }
            if let Some(saved) = self.reuse_body(head, revision, digest, deadline).await? {
                return Response::from_json(&saved);
            }
        }
        let raw_type = "application/json";
        let (body, content_type) = if digest.is_some() {
            crate::revision_body::encode(body, raw_type)
                .map_err(|_| Error::from("Revision compression failed"))?
        } else {
            (body, raw_type)
        };
        if !self.reserve_write(revision, expected, deadline).await? {
            return Response::error("The save could not start. Reopen the editor.", 409);
        }
        // Keep the reservation until the object write is known to have settled.
        storage(env)?
            .put(
                &env.var("KOFRA_BUCKET")?.to_string(),
                &self.key(revision),
                body,
                Some(content_type),
            )
            .await
            .map_err(|_| Error::from("Sheet body write failed"))?;

        let revision = revision.to_string();
        let write = match expected {
            Some(expected) => self
                .db
                .prepare("UPDATE sheets SET revision = ?, saved_at = CURRENT_TIMESTAMP WHERE owner = ?2 AND revision = ?3
                  AND EXISTS (SELECT 1 FROM retained_versions WHERE owner = ?2 AND revision = ?1 AND writing = 1 AND expires > unixepoch())
                  AND NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?2) RETURNING id, revision")
                .bind(&[revision.clone().into(), self.owner.clone().into(), expected.to_string().into()])?,
            None => self
                .db
                .prepare("INSERT INTO sheets (id, revision, owner) SELECT ?3, ?1, ?2 WHERE EXISTS (SELECT 1 FROM retained_versions WHERE owner = ?2 AND revision = ?1 AND writing = 1 AND expires > unixepoch())
                  AND NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?2)
                  ON CONFLICT(owner) DO NOTHING RETURNING id, revision")
                .bind(&[revision.clone().into(), self.owner.clone().into(), Uuid::new_v4().to_string().into()])?,
        };
        let mut commit = vec![write];
        if let Some(digest) = digest {
            commit.push(self.record_body(&revision, &digest)?);
        }
        commit.push(self.release_write(&revision)?);
        commit.push(self.retire_write(&revision)?);
        let result = match self.db.batch(commit).await {
            Ok(results) => results,
            Err(problem) => {
                // The PUT completed. Keep the failed write on the expiry list.
                let _ = self.retire_write(&revision)?.run().await;
                return Err(problem);
            }
        };
        let Some(saved) = result[0].results::<Head>()?.into_iter().next() else {
            return Response::error("A newer revision exists.", 409);
        };
        Response::from_json(&saved)
    }
}

fn storage(env: &Env) -> Result<Client<WorkersTransport>> {
    let credentials = Credentials::new(
        &env.secret("KOFRA_ACCESS_KEY_ID")?.to_string(),
        &env.secret("KOFRA_SECRET_ACCESS_KEY")?.to_string(),
    )
    .map_err(|_| Error::from("Storage credentials invalid"))?;
    Client::new(
        &env.var("KOFRA_ENDPOINT")?.to_string(),
        &env.var("KOFRA_REGION")?.to_string(),
        credentials,
        WorkersTransport,
    )
    .map_err(|_| Error::from("Storage configuration invalid"))
}

fn enabled(env: &Env) -> bool {
    env.var("SHEETS_TEST_ENABLED")
        .is_ok_and(|value| value.to_string() == "true")
}

async fn route(req: Request, env: &Env) -> Result<Response> {
    let csv = matches!(req.path().as_str(), "/csv/import" | "/csv/export");
    if (!matches!(req.path().as_str(), "/sheet" | "/admission" | "/versions") && !csv)
        || !enabled(env)
    {
        return Response::error("Unavailable.", 404);
    }
    // This Worker has no public ingress. The web service binding sends the
    // subject after checking the core session and entitlement for every request.
    let Some(subject) = req.headers().get("x-sheet-subject")? else {
        return Response::error("Sign in first.", 401);
    };
    if subject.is_empty() || subject.len() > 255 {
        return Response::error("Invalid session.", 401);
    }
    let target = req.headers().get("x-sheet-id")?;
    // Untargeted CSV requests operate only on the current draft from the caller.
    if csv && target.is_none() {
        return crate::csv::convert(req).await;
    }
    let workspace = Workspace::new(env, &subject)?;
    if req.path() == "/admission" {
        return workspace.admission(req.method()).await;
    }
    if req.path() == "/sheet" && req.method() == Method::Delete {
        if !lifecycle::enabled(env) {
            return Response::error("Deletion is unavailable.", 404);
        }
        let Some(deadline) = lifecycle::write_deadline(&req)? else {
            return Response::error("Reload the editor before deleting.", 409);
        };
        let target = req
            .headers()
            .get("x-sheet-id")?
            .and_then(|id| Uuid::parse_str(&id).ok());
        let expected = req
            .headers()
            .get("if-match")?
            .and_then(|revision| Uuid::parse_str(&revision).ok());
        let (Some(target), Some(expected)) = (target, expected) else {
            return Response::error("Select a saved revision before deleting.", 400);
        };
        return workspace.delete(env, target, expected, deadline).await;
    }
    if req.path() == "/sheet"
        && req.method() == Method::Put
        && target.is_none()
        && !revisions::enabled(env)
    {
        // The reservation checks the caller's expected revision atomically,
        // so a plain edit needs no separate head read.
        return save_request(req, env, &workspace, None).await;
    }
    let head = workspace.head().await?;
    if let Some(target) = target {
        // Look up only the caller's row. Foreign and missing IDs get the same
        // response before any storage access or CSV conversion.
        if Uuid::parse_str(&target)
            .ok()
            .zip(head.as_ref())
            .is_none_or(|(id, head)| head.id != id)
        {
            return Response::error("You do not have access to this sheet.", 403);
        }
    }
    if csv {
        return crate::csv::convert(req).await;
    }
    if req.path() == "/versions" {
        return versions::route(&workspace, &req, env, head).await;
    }
    match req.method() {
        Method::Get => match head {
            Some(head) => workspace.read(env, head).await,
            None => Response::from_json(&None::<Sheet>),
        },
        Method::Put => save_request(req, env, &workspace, head).await,
        _ => Response::error("Method not allowed.", 405),
    }
}

#[wasm_bindgen(inline_js = r#"
export function emitRequestError(requestId, status, method, route, cause) {
    const fields = { message: "sheet_request_failed", event: "sheet_request_failed", requestId, status, method, route };
    if (cause) fields.cause = cause;
    if (status >= 500) {
        console.error(fields);
    } else {
        console.warn(fields);
    }
}
"#)]
extern "C" {
    #[wasm_bindgen(js_name = emitRequestError)]
    fn emit_request_error(
        request_id: &str,
        status: u16,
        method: &str,
        route: &str,
        cause: Option<&str>,
    );
}

fn log_route(path: &str) -> &'static str {
    match path {
        "/versions" => "/versions",
        "/admission" => "/admission",
        "/csv/import" => "/csv/import",
        "/csv/export" => "/csv/export",
        "/sheet" => "/sheet",
        _ => "/:other",
    }
}

// Application failures this Worker raises. Any other message is logged as a
// generic label so request data in a future message cannot reach the logs.
const APP_FAILURES: &[&str] = &[
    "Account purge needs retry",
    "Closure acknowledgement failed",
    "Closure delivery unavailable",
    "Invalid closure delivery",
    "Invalid lane",
    "Invalid owner scope",
    "Invalid sheet encoding",
    "Member deletion needs retry",
    "Saved version unavailable",
    "Sheet body unavailable",
    "Sheet body write failed",
    "Storage configuration invalid",
    "Storage credentials invalid",
    "Storage deletion failed",
    "Storage key outside cleanup prefix",
    "Storage listing failed",
    "Unexpected storage listing",
    "Version expiry needs retry",
];

// Runtime and D1 messages can echo request data, so only their kind is logged.
fn failure_cause(error: &Error) -> &'static str {
    match error {
        Error::RustError(message) if message.starts_with("Binding `") => "Binding unavailable",
        Error::RustError(message) => APP_FAILURES
            .iter()
            .find(|known| **known == message)
            .copied()
            .unwrap_or("Application error"),
        Error::D1(_) => "D1 request failed",
        Error::JsError(_) | Error::Internal(_) | Error::UnknownJsError { .. } => {
            "Runtime call failed"
        }
        Error::BindingError(_) => "Binding unavailable",
        Error::Json(_) | Error::SerdeJsonError(_) | Error::SerdeWasmBindgenError(_) => {
            "Serialization failed"
        }
        Error::BadEncoding | Error::Utf8Error(_) => "Invalid encoding",
        _ => "Internal error",
    }
}

async fn save_request(
    mut req: Request,
    env: &Env,
    workspace: &Workspace,
    addressed_head: Option<Head>,
) -> Result<Response> {
    let Some(deadline) = lifecycle::write_deadline(&req)? else {
        return Response::error("Reload the editor before saving.", 409);
    };
    let expected = req.headers().get("if-match")?;
    let expected = match expected.as_deref() {
        Some("") | None => None,
        Some(value) => match Uuid::parse_str(value) {
            Ok(revision) => Some(revision),
            Err(_) => return Response::error("Invalid revision.", 400),
        },
    };
    if addressed_head
        .as_ref()
        .is_some_and(|head| Some(head.revision) != expected)
    {
        return Response::error("A newer revision exists.", 409);
    }
    let body = req.bytes().await?;
    if body.len() > MAX_BODY_BYTES || std::str::from_utf8(&body).is_err() {
        return Response::error("Sheet exceeds the size limit.", 400);
    }
    workspace
        .save(
            env,
            addressed_head,
            expected,
            body,
            deadline,
            SaveKind::Edit,
        )
        .await
}

#[event(fetch)]
async fn main(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let request_id = req
        .headers()
        .get("x-request-id")?
        .and_then(|value| Uuid::parse_str(&value).ok())
        .unwrap_or_else(Uuid::new_v4);
    let method = req.method();
    let path = log_route(&req.path());
    let mut cause = None;
    let mut response = match route(req, &env).await {
        Ok(response) => response,
        Err(error) => {
            cause = Some(failure_cause(&error));
            Response::error("Sheet service temporarily unavailable.", 503)?
        }
    };
    let status = response.status_code();
    if status >= 400 {
        emit_request_error(
            &request_id.to_string(),
            status,
            method.as_ref(),
            path,
            cause,
        );
        let message = response.text().await?;
        response = Response::builder()
            .with_status(status)
            .with_headers(response.headers().clone())
            .ok(format!("{message}\nRequest ID {request_id}"))?;
    }
    response
        .headers_mut()
        .set("x-request-id", &request_id.to_string())?;
    response.headers_mut().set("cache-control", "no-store")?;
    for (name, value) in RESPONSE_HEADERS {
        response.headers_mut().set(name, value)?;
    }
    response
        .headers_mut()
        .set("content-security-policy", LOCKED_CSP)?;
    Ok(response)
}
