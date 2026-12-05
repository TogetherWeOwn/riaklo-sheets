use futures_util::StreamExt;
use serde::de::{Error, IgnoredAny, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use std::fmt;
use std::marker::PhantomData;

use sheet_formulas::csv::{self, CsvError};
use worker::{Method, Request, Response, Result};

// JSON can escape a byte as six bytes. Allow room for the array delimiters
// and empty fields of a full grid while bounding memory before deserialization.
const MAX_EXPORT_BODY: usize = 6 * csv::MAX_BYTES + 4 * csv::MAX_ROWS * csv::MAX_COLUMNS;

pub async fn convert(mut req: Request) -> Result<Response> {
    if req.method() != Method::Post {
        return Response::error("Method not allowed.", 405);
    }
    let importing = req.path() == "/csv/import";
    let limit = if importing {
        csv::MAX_BYTES
    } else {
        MAX_EXPORT_BODY
    };
    let mut bytes = Vec::new();
    if let Ok(mut stream) = req.stream() {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            if chunk.len() > limit - bytes.len() {
                return Response::error(CsvError::Size.to_string(), 413);
            }
            bytes.extend_from_slice(&chunk);
        }
    }
    if importing {
        return match csv::import(&bytes) {
            Ok(rows) => Response::from_json(&rows),
            Err(error) => rejected(error),
        };
    }

    type Row = BoundedSequence<String, { csv::MAX_COLUMNS }>;
    let rows = match serde_json::from_slice::<BoundedSequence<Row, { csv::MAX_ROWS }>>(&bytes) {
        Ok(rows) => rows.0.into_iter().map(|row| row.0).collect::<Vec<_>>(),
        Err(_) => return Response::error("The CSV export grid is invalid.", 400),
    };
    match csv::export(&rows) {
        Ok(text) => Response::ok(text),
        Err(error) => rejected(error),
    }
}

fn rejected(error: CsvError) -> Result<Response> {
    let status = if error == CsvError::Size { 413 } else { 400 };
    Response::error(error.to_string(), status)
}

struct BoundedSequence<T, const LIMIT: usize>(Vec<T>);

impl<'de, T: Deserialize<'de>, const LIMIT: usize> Deserialize<'de> for BoundedSequence<T, LIMIT> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct BoundedVisitor<T, const LIMIT: usize>(PhantomData<T>);

        impl<'de, T: Deserialize<'de>, const LIMIT: usize> Visitor<'de> for BoundedVisitor<T, LIMIT> {
            type Value = BoundedSequence<T, LIMIT>;

            fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(out, "an array with at most {LIMIT} entries")
            }

            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut sequence: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut entries = Vec::new();
                for _ in 0..LIMIT {
                    let Some(entry) = sequence.next_element()? else {
                        return Ok(BoundedSequence(entries));
                    };
                    entries.push(entry);
                }
                if sequence.next_element::<IgnoredAny>()?.is_some() {
                    return Err(A::Error::invalid_length(LIMIT + 1, &self));
                }
                Ok(BoundedSequence(entries))
            }
        }

        deserializer.deserialize_seq(BoundedVisitor::<T, LIMIT>(PhantomData))
    }
}
