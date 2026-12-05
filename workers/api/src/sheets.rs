use kofra_s3::{Client, Credentials, WorkersTransport};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use worker::*;

const MAX_BODY_BYTES: usize = 128 * 1024;

#[derive(Deserialize)]
struct Head {
    id: Uuid,
    revision: Uuid,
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
        let lane = env.var("TEST_LANE")?.to_string();
        if !lane.starts_with("sheets")
            || lane.len() > 32
            || !lane
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        {
            return Err("Invalid lane".into());
        }
        let mut digest = Sha256::new();
        digest.update(issuer.as_bytes());
        digest.update([0]);
        digest.update(subject.as_bytes());
        let owner = format!("{:x}", digest.finalize());
        Ok(Self {
            prefix: format!("lanes/{lane}/sheets/{owner}"),
            owner,
            db: env.d1("SHEETS_DB")?,
        })
    }

    fn key(&self, revision: Uuid) -> String {
        format!("{}/{revision}", self.prefix)
    }

    async fn head(&self) -> Result<Option<Head>> {
        self.db
            .prepare("SELECT id, revision FROM sheets WHERE owner = ?")
            .bind(&[self.owner.clone().into()])?
            .first(None)
            .await
    }

    async fn read(&self, env: &Env, head: Head) -> Result<Response> {
        let Head { id, revision } = head;
        let object = storage(env)?
            .get(&env.var("KOFRA_BUCKET")?.to_string(), &self.key(revision))
            .await
            .map_err(|_| Error::from("Sheet body unavailable"))?;
        let body =
            String::from_utf8(object.body).map_err(|_| Error::from("Invalid sheet encoding"))?;
        Response::from_json(&Sheet { id, revision, body })
    }

    async fn save(&self, env: &Env, head: Option<Head>, body: Vec<u8>) -> Result<Response> {
        let revision = Uuid::new_v4();
        // Keep the previous object intact until (and after) the head changes.
        // Old and unpublished objects stay in the disposable test-lane prefix.
        storage(env)?
            .put(
                &env.var("KOFRA_BUCKET")?.to_string(),
                &self.key(revision),
                body,
                Some("application/json"),
            )
            .await
            .map_err(|_| Error::from("Sheet body write failed"))?;

        let revision = revision.to_string();
        let write = match head {
            Some(head) => self
                .db
                .prepare("UPDATE sheets SET revision = ?, saved_at = CURRENT_TIMESTAMP WHERE owner = ? AND id = ? AND revision = ?")
                .bind(&[revision.clone().into(), self.owner.clone().into(), head.id.to_string().into(), head.revision.to_string().into()])?,
            None => self
                .db
                .prepare("INSERT INTO sheets (id, revision, owner) VALUES (?, ?, ?) ON CONFLICT(owner) DO NOTHING")
                .bind(&[Uuid::new_v4().to_string().into(), revision.clone().into(), self.owner.clone().into()])?,
        };
        if write.run().await?.meta()?.and_then(|meta| meta.changes) != Some(1) {
            return Response::error("A newer revision exists.", 409);
        }
        Response::from_json(&HeadResponse { revision })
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

#[derive(Serialize)]
struct HeadResponse {
    revision: String,
}

async fn route(mut req: Request, env: &Env) -> Result<Response> {
    let csv = matches!(req.path().as_str(), "/csv/import" | "/csv/export");
    if (req.path() != "/sheet" && !csv)
        || !env
            .var("SHEETS_TEST_ENABLED")
            .is_ok_and(|value| value.to_string() == "true")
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
    match req.method() {
        Method::Get => match head {
            Some(head) => workspace.read(env, head).await,
            None => Response::from_json(&None::<Sheet>),
        },
        Method::Put => {
            let expected = req.headers().get("if-match")?;
            let expected = match expected.as_deref() {
                Some("") | None => None,
                Some(value) => match Uuid::parse_str(value) {
                    Ok(revision) => Some(revision),
                    Err(_) => return Response::error("Invalid revision.", 400),
                },
            };
            if head.as_ref().map(|head| head.revision) != expected {
                return Response::error("A newer revision exists.", 409);
            }
            let body = req.bytes().await?;
            if body.len() > MAX_BODY_BYTES || std::str::from_utf8(&body).is_err() {
                return Response::error("Sheet exceeds the size limit.", 400);
            }
            workspace.save(env, head, body).await
        }
        _ => Response::error("Method not allowed.", 405),
    }
}

#[event(fetch)]
async fn main(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let request_id = req
        .headers()
        .get("x-request-id")?
        .and_then(|value| Uuid::parse_str(&value).ok())
        .unwrap_or_else(Uuid::new_v4);
    let mut response = match route(req, &env).await {
        Ok(response) => response,
        Err(_) => Response::error("Sheet service temporarily unavailable.", 503)?,
    };
    let status = response.status_code();
    if status >= 400 {
        console_error!(
            "sheet_request_failed request_id={} status={}",
            request_id,
            status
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
    Ok(response)
}
