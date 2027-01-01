//! OpenSC `sc-hsm-tool --wrap-key` / `--unwrap-key` file format helpers.
//!
//! OpenSC writes DER: `SEQUENCE { OCTET STRING wrapped_key, [PRKD TLV],
//! [certificate TLV] }` where the OCTET STRING holds the raw card wrap
//! response (`00 72 <id> 92`) and the optional trailing TLVs are the
//! private-key description (`C4xx`) and certificate (`CExx`) verbatim.
//!
//! Pure DER encode/decode only - no card access, no crypto.

const TAG_SEQUENCE: u8 = 0x30;
const TAG_OCTET_STRING: u8 = 0x04;
const MAX_KEY_BLOB: usize = 4096;
const MAX_PRKD: usize = 4096;
const MAX_CERT: usize = 8192;
const MAX_TOTAL: usize = 16384;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenscWrapped {
    pub key_blob: Vec<u8>,
    pub prkd: Option<Vec<u8>>,
    pub cert: Option<Vec<u8>>,
}

/// Read one DER TLV at `*pos`, advancing `*pos` past it.
/// Returns `(first_tag_byte, constructed, content_slice, total_tlv_slice)`.
fn read_tlv<'a>(
    data: &'a [u8],
    pos: &mut usize,
) -> Result<(u8, bool, &'a [u8], &'a [u8]), &'static str> {
    let start = *pos;
    if start >= data.len() {
        return Err("unexpected end of data");
    }
    let first = data[start];
    let constructed = first & 0x20 != 0;
    let mut i = start + 1;
    // High-tag-number form: consume continuation bytes (certificates may use
    // multi-byte tags such as CVC's 7F21).
    if first & 0x1F == 0x1F {
        loop {
            if i >= data.len() {
                return Err("truncated tag");
            }
            let b = data[i];
            i += 1;
            if b & 0x80 == 0 {
                break;
            }
            if i - start > 5 {
                return Err("tag too long");
            }
        }
    }
    if i >= data.len() {
        return Err("truncated length");
    }
    let l0 = data[i];
    i += 1;
    let len = if l0 & 0x80 == 0 {
        l0 as usize
    } else {
        let n = (l0 & 0x7F) as usize;
        if n == 0 {
            return Err("indefinite length not allowed");
        }
        if n > 4 {
            return Err("length field too long");
        }
        if i + n > data.len() {
            return Err("truncated length");
        }
        if data[i] == 0 {
            return Err("non-minimal length encoding");
        }
        let mut v = 0usize;
        for _ in 0..n {
            v = (v << 8) | data[i] as usize;
            i += 1;
        }
        if v < 0x80 {
            return Err("non-minimal length encoding");
        }
        v
    };
    let end = i.checked_add(len).ok_or("length overflow")?;
    if end > data.len() {
        return Err("truncated value");
    }
    *pos = end;
    Ok((first, constructed, &data[i..end], &data[start..end]))
}

pub fn decode_opensc_wrapped(data: &[u8]) -> Result<OpenscWrapped, &'static str> {
    if data.is_empty() {
        return Err("empty file");
    }
    if data.len() > MAX_TOTAL {
        return Err("file too large");
    }
    let mut pos = 0usize;
    let (tag, constructed, content, _) = read_tlv(data, &mut pos)?;
    if pos != data.len() {
        return Err("trailing bytes after outer SEQUENCE");
    }
    if tag != TAG_SEQUENCE || !constructed {
        return Err("outer value is not a SEQUENCE");
    }

    let mut inner = 0usize;
    let (t0, c0, v0, _) = read_tlv(content, &mut inner)?;
    if t0 != TAG_OCTET_STRING || c0 {
        return Err("first element is not an OCTET STRING");
    }
    if v0.is_empty() || v0.len() > MAX_KEY_BLOB {
        return Err("wrapped key size out of range");
    }
    let key_blob = v0.to_vec();

    let mut prkd = None;
    if inner < content.len() {
        let (_, _, v1, total1) = read_tlv(content, &mut inner)?;
        if v1.is_empty() || v1.len() > MAX_PRKD {
            return Err("PRKD size out of range");
        }
        prkd = Some(total1.to_vec());
    }

    let mut cert = None;
    if inner < content.len() {
        let (_, _, v2, total2) = read_tlv(content, &mut inner)?;
        if v2.is_empty() || v2.len() > MAX_CERT {
            return Err("certificate size out of range");
        }
        cert = Some(total2.to_vec());
    }

    if inner != content.len() {
        return Err("too many elements in wrapped key");
    }
    Ok(OpenscWrapped {
        key_blob,
        prkd,
        cert,
    })
}

fn write_len(len: usize, out: &mut Vec<u8>) -> Result<(), &'static str> {
    if len < 0x80 {
        out.push(len as u8);
        return Ok(());
    }
    let bytes = len.to_be_bytes();
    let first = bytes.iter().position(|b| *b != 0).ok_or("invalid length")?;
    let n = bytes.len() - first;
    if n > 4 {
        return Err("length too large");
    }
    out.push(0x80 | n as u8);
    out.extend_from_slice(&bytes[first..]);
    Ok(())
}

fn validate_raw_tlv(raw: &[u8], max_content: usize, what: &'static str) -> Result<(), &'static str> {
    let mut pos = 0usize;
    let (_, _, content, _) = read_tlv(raw, &mut pos)?;
    if pos != raw.len() {
        return Err(what);
    }
    if content.is_empty() || content.len() > max_content {
        return Err(what);
    }
    Ok(())
}

pub fn encode_opensc_wrapped(
    key_blob: &[u8],
    prkd: Option<&[u8]>,
    cert: Option<&[u8]>,
) -> Result<Vec<u8>, &'static str> {
    if key_blob.is_empty() || key_blob.len() > MAX_KEY_BLOB {
        return Err("wrapped key size out of range");
    }
    if cert.is_some() && prkd.is_none() {
        return Err("certificate requires a PRKD element");
    }
    let mut body = Vec::new();
    body.push(TAG_OCTET_STRING);
    write_len(key_blob.len(), &mut body)?;
    body.extend_from_slice(key_blob);
    if let Some(p) = prkd {
        validate_raw_tlv(p, MAX_PRKD, "invalid PRKD element")?;
        body.extend_from_slice(p);
    }
    if let Some(c) = cert {
        validate_raw_tlv(c, MAX_CERT, "invalid certificate element")?;
        body.extend_from_slice(c);
    }
    let mut out = Vec::with_capacity(body.len() + 4);
    out.push(TAG_SEQUENCE);
    write_len(body.len(), &mut out)?;
    out.extend_from_slice(&body);
    if out.len() > MAX_TOTAL {
        return Err("wrapped key file too large");
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_tlv(tag: &[u8], content: &[u8]) -> Vec<u8> {
        let mut out = tag.to_vec();
        write_len(content.len(), &mut out).unwrap();
        out.extend_from_slice(content);
        out
    }

    #[test]
    fn roundtrip_key_only() {
        let blob = vec![0xAA; 331];
        let encoded = encode_opensc_wrapped(&blob, None, None).unwrap();
        assert_eq!(encoded[0], 0x30);
        let mut pos = 0usize;
        let (_, _, outer_content, _) = read_tlv(&encoded, &mut pos).unwrap();
        assert_eq!(outer_content[0], 0x04);
        let decoded = decode_opensc_wrapped(&encoded).unwrap();
        assert_eq!(decoded.key_blob, blob);
        assert!(decoded.prkd.is_none());
        assert!(decoded.cert.is_none());
    }

    #[test]
    fn roundtrip_with_prkd_and_cert() {
        let blob = vec![0x11; 700];
        let prkd = synthetic_tlv(&[0x30], &[0x30, 0x05, 0x0C, 0x03, b'k', b'e', b'y']);
        let cert = synthetic_tlv(&[0x30], &[0x01, 0x02, 0x03]);
        let encoded = encode_opensc_wrapped(&blob, Some(&prkd), Some(&cert)).unwrap();
        let decoded = decode_opensc_wrapped(&encoded).unwrap();
        assert_eq!(decoded.key_blob, blob);
        assert_eq!(decoded.prkd.as_deref(), Some(prkd.as_slice()));
        assert_eq!(decoded.cert.as_deref(), Some(cert.as_slice()));

        // Multi-byte tag certificate (e.g. CVC 7F21) parses too.
        let cvc = synthetic_tlv(&[0x7F, 0x21], &[0x01, 0x02]);
        let enc2 = encode_opensc_wrapped(&blob, Some(&prkd), Some(&cvc)).unwrap();
        let dec2 = decode_opensc_wrapped(&enc2).unwrap();
        assert_eq!(dec2.cert.as_deref(), Some(cvc.as_slice()));
    }

    #[test]
    fn long_form_lengths_roundtrip() {
        let blob = vec![0x42; 130];
        let encoded = encode_opensc_wrapped(&blob, None, None).unwrap();
        // Outer 30 81 85 ... and inner 04 81 82 ...
        assert_eq!(&encoded[..3], &[0x30, 0x81, 0x85]);
        assert_eq!(&encoded[3..6], &[0x04, 0x81, 0x82]);
        assert_eq!(decode_opensc_wrapped(&encoded).unwrap().key_blob, blob);
    }

    #[test]
    fn rejects_malformed() {
        assert!(decode_opensc_wrapped(&[]).is_err());
        assert!(decode_opensc_wrapped(&[0x04, 0x01, 0x00]).is_err());
        assert!(decode_opensc_wrapped(&[0x30, 0x00]).is_err());
        let blob = vec![1u8; 16];
        let ok = encode_opensc_wrapped(&blob, None, None).unwrap();
        // trailing byte
        let mut bad = ok.clone();
        bad.push(0);
        assert!(decode_opensc_wrapped(&bad).is_err());
        // truncated
        assert!(decode_opensc_wrapped(&ok[..ok.len() - 1]).is_err());
        // wrong first element tag
        let bad_first = [0x30, 0x04, 0x02, 0x01, 0x00];
        assert!(decode_opensc_wrapped(&bad_first).is_err());
        // empty key
        let empty_key = [0x30, 0x02, 0x04, 0x00];
        assert!(decode_opensc_wrapped(&empty_key).is_err());
        // too many elements
        let mut many = vec![0x04, 0x01, 0xAA];
        many.extend_from_slice(&[0x05, 0x00]);
        many.extend_from_slice(&[0x05, 0x00]);
        many.extend_from_slice(&[0x05, 0x00]);
        let mut outer = vec![0x30];
        write_len(many.len(), &mut outer).unwrap();
        outer.extend_from_slice(&many);
        assert!(decode_opensc_wrapped(&outer).is_err());
        // indefinite length
        assert!(decode_opensc_wrapped(&[0x30, 0x80, 0x00, 0x00]).is_err());
        // non-minimal length
        assert!(decode_opensc_wrapped(&[0x30, 0x81, 0x03, 0x04, 0x01, 0xAA]).is_err());
    }

    #[test]
    fn encode_rejects_cert_without_prkd_and_bad_payloads() {
        let blob = vec![1u8; 8];
        let cert = synthetic_tlv(&[0x30], &[0x01]);
        assert!(encode_opensc_wrapped(&blob, None, Some(&cert)).is_err());
        assert!(encode_opensc_wrapped(&[], None, None).is_err());
        assert!(encode_opensc_wrapped(&blob, Some(&[0x30, 0x00]), None).is_err());
        assert!(encode_opensc_wrapped(&blob, Some(&[0x30, 0x01, 0x00, 0x00]), None).is_err());
    }
}
