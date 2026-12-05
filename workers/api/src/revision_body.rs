use flate2::{bufread::GzDecoder, write::GzEncoder, Compression};
use std::io::{self, Read, Write};

const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];

pub(crate) fn encode(body: Vec<u8>, raw_type: &'static str) -> io::Result<(Vec<u8>, &'static str)> {
    let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
    gzip.write_all(&body)?;
    let compressed = gzip.finish()?;
    if compressed.len() < body.len() {
        Ok((compressed, "application/gzip"))
    } else {
        Ok((body, raw_type))
    }
}

pub(crate) fn decode(stored: Vec<u8>, limit: usize) -> io::Result<Vec<u8>> {
    // All legacy objects are UTF-8. The gzip magic cannot prefix valid UTF-8.
    if !stored.starts_with(&GZIP_MAGIC) && stored.len() <= limit {
        return Ok(stored);
    }
    let mut gzip = GzDecoder::new(stored.as_slice());
    let mut body = Vec::new();
    (&mut gzip).take(limit as u64 + 1).read_to_end(&mut body)?;
    if body.len() > limit || !gzip.get_ref().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid revision body",
        ));
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_and_compressed_bodies_round_trip() {
        let body = "Café \r\n=SUM(A1:A2)\n".repeat(100).into_bytes();
        let (stored, kind) = encode(body.clone(), "text/plain").unwrap();
        assert_eq!(kind, "application/gzip");
        assert_eq!(decode(stored, body.len()).unwrap(), body);

        let body = b"small".to_vec();
        let (stored, kind) = encode(body.clone(), "text/plain").unwrap();
        assert_eq!(kind, "text/plain");
        assert_eq!(stored, body);
        assert_eq!(decode(stored, body.len()).unwrap(), body);
    }

    #[test]
    fn rejects_oversized_truncated_and_trailing_data() {
        let body = vec![b'x'; 200];
        let (stored, _) = encode(body, "text/plain").unwrap();
        assert!(decode(stored.clone(), 199).is_err());
        assert!(decode(stored[..stored.len() - 1].to_vec(), 200).is_err());
        assert!(decode([stored, vec![0]].concat(), 200).is_err());
        assert!(decode(b"overflow".to_vec(), 4).is_err());
    }
}
