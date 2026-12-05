use super::{storage, Head, Workspace};
use uuid::Uuid;
use worker::*;

pub(super) fn enabled(env: &Env) -> bool {
    env.var("REVISION_BYTES_ENABLED")
        .is_ok_and(|value| value.to_string() == "true")
}

impl Workspace {
    pub(super) async fn fetch_body(
        &self,
        env: &Env,
        body_revision: Uuid,
    ) -> Result<Option<Vec<u8>>> {
        let object = match storage(env)?
            .get(
                &env.var("KOFRA_BUCKET")?.to_string(),
                &self.key(body_revision),
            )
            .await
        {
            Ok(object) => object,
            Err(kofra_s3::Error::Service { status, code, .. })
                if status.as_u16() == 404 && code.as_deref() == Some("NoSuchKey") =>
            {
                return Ok(None);
            }
            Err(_) => return Err("Saved body unavailable".into()),
        };
        let body = crate::revision_body::decode(object.body, super::MAX_BODY_BYTES)
            .map_err(|_| Error::from("Invalid stored revision body"))?;
        Ok(Some(body))
    }

    pub(super) async fn unchanged(
        &self,
        env: &Env,
        head: &Head,
        digest: &str,
        body: &[u8],
    ) -> bool {
        if let Some(saved_digest) = &head.digest {
            return digest == saved_digest;
        }
        // The head may predate digest metadata. A missing or unreadable old
        // body cannot establish equality and should still allow a new write.
        self.fetch_body(env, head.revision)
            .await
            .is_ok_and(|saved| saved.is_some_and(|saved| saved == body))
    }

    pub(super) async fn confirm_unchanged(&self, head: &Head, deadline: i64) -> Result<Response> {
        let current = self
            .db
            .prepare(
                "SELECT revision FROM sheets WHERE owner = ?1 AND id = ?2 AND revision = ?3
             AND unixepoch() <= ?4 AND NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?1)",
            )
            .bind(&[
                self.owner.clone().into(),
                head.id.to_string().into(),
                head.revision.to_string().into(),
                (deadline as f64).into(),
            ])?
            .first::<String>(Some("revision"))
            .await?;
        if current.is_none() {
            return Response::error("A newer revision exists.", 409);
        }
        Response::from_json(head)
    }

    pub(super) async fn reuse_body(
        &self,
        head: &Head,
        revision: Uuid,
        digest: &str,
        deadline: i64,
    ) -> Result<Option<Head>> {
        let owner = self.owner.clone();
        let id = head.id.to_string();
        let expected = head.revision.to_string();
        let revision = revision.to_string();
        // Install the reference only from a confirmed, usable revision. An
        // expired or marked revision cannot acquire new references while its
        // object is being deleted. Publish the reference and head atomically.
        let reference = self.db.prepare(
            "INSERT INTO revision_bodies (owner, revision, digest, body_revision)
             SELECT b.owner, ?1, b.digest, b.body_revision FROM revision_bodies b
             JOIN sheets h ON h.owner = b.owner
             WHERE b.owner = ?2 AND h.id = ?3 AND h.revision = ?4 AND b.digest = ?5
               AND unixepoch() <= ?6 AND NOT EXISTS (SELECT 1 FROM erasures WHERE owner = ?2)
               AND (b.revision = h.revision OR EXISTS (
                 SELECT 1 FROM retained_versions v WHERE v.owner = b.owner AND v.revision = b.revision
                   AND v.writing = 0 AND v.saved_at IS NOT NULL AND v.compact_after IS NULL
                   AND v.expires > unixepoch()
               )) LIMIT 1",
        )
        .bind(&[
            revision.clone().into(),
            owner.clone().into(),
            id.clone().into(),
            expected.clone().into(),
            digest.into(),
            (deadline as f64).into(),
        ])?;
        let publish = self
            .db
            .prepare(
                "UPDATE sheets SET revision = ?1, saved_at = CURRENT_TIMESTAMP
             WHERE owner = ?2 AND id = ?3 AND revision = ?4
               AND EXISTS (SELECT 1 FROM revision_bodies WHERE owner = ?2 AND revision = ?1)
             RETURNING id, revision",
            )
            .bind(&[revision.into(), owner.into(), id.into(), expected.into()])?;
        let result = self.db.batch(vec![reference, publish]).await?;
        Ok(result[1].results::<Head>()?.into_iter().next())
    }

    pub(super) fn record_body(&self, revision: &str, digest: &str) -> Result<D1PreparedStatement> {
        self.db
            .prepare(
                "INSERT INTO revision_bodies (owner, revision, digest, body_revision)
             SELECT owner, revision, ?3, revision FROM sheets WHERE owner = ?1 AND revision = ?2",
            )
            .bind(&[self.owner.clone().into(), revision.into(), digest.into()])
    }
}
