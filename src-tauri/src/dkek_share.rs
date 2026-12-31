//! OpenSC `sc-hsm-tool --create-dkek-share` `.pbe` DKEK share files.
//!
//! Format compatibility facts (verified against OpenSC's `sc-hsm-tool.c` and
//! OpenSSL's `EVP_BytesToKey`):
//! - File size is exactly 64 bytes: ASCII `Salted__` (8), salt (8),
//!   ciphertext (48).
//! - Cipher is AES-256-CBC over the 32-byte DKEK share with PKCS#7 padding
//!   (32 + 16 padding bytes = 48).
//! - Key (32) and IV (16) come from
//!   `EVP_BytesToKey(EVP_aes_256_cbc(), EVP_md5(), salt, password, len,
//!   iterations = 10_000_000)` — three MD5 digest chains, each hashed
//!   10,000,000 times, with the previous digest prepended for chains 2+.
//!   This is the legacy OpenSSL KDF OpenSC uses; it is not PBKDF2.
//!
//! Safety: the derived key, IV, plaintext and share are zeroized after use.
//! The password and decrypted share must never be logged or persisted.
//! Input may also be the ASCII hex dump of the same 64 bytes (128 hex chars
//! with optional whitespace), since users often paste/dump the binary file.

use aes::cipher::{block_padding::Pkcs7, BlockModeDecrypt, KeyIvInit};
#[cfg(test)]
use aes::cipher::BlockModeEncrypt;
use md5::{Digest, Md5};
use zeroize::{Zeroize, Zeroizing};

/// Exact size of a binary OpenSC `.pbe` DKEK share file.
pub const PBE_FILE_LEN: usize = 64;
const HEADER_LEN: usize = 16;
const SALT_LEN: usize = 8;
const CIPHERTEXT_LEN: usize = 48;
const SHARE_LEN: usize = 32;
const OPEN_SC_ITERATIONS: u32 = 10_000_000;
const MAGIC: &[u8; 8] = b"Salted__";

type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareError {
    /// Not 64 binary bytes and not a 128-char hex dump of them.
    BadLength,
    /// Missing `Salted__` magic after normalization.
    BadMagic,
    /// Empty password supplied.
    EmptyPassword,
    /// Wrong password or corrupted ciphertext/padding.
    DecryptFailed,
}

/// Decrypt an OpenSC `.pbe` DKEK share file into its raw 32-byte share.
/// The returned buffer is zeroized on drop.
pub fn decrypt_share(file: &[u8], password: &str) -> Result<Zeroizing<[u8; SHARE_LEN]>, ShareError> {
    decrypt_share_with_iterations(file, password, OPEN_SC_ITERATIONS)
}

fn decrypt_share_with_iterations(
    file: &[u8],
    password: &str,
    iterations: u32,
) -> Result<Zeroizing<[u8; SHARE_LEN]>, ShareError> {
    let raw = normalize_file(file)?;
    if &raw[..MAGIC.len()] != MAGIC {
        return Err(ShareError::BadMagic);
    }
    if password.is_empty() {
        return Err(ShareError::EmptyPassword);
    }
    let mut salt = [0u8; SALT_LEN];
    salt.copy_from_slice(&raw[MAGIC.len()..HEADER_LEN]);

    let mut key_iv = Zeroizing::new([0u8; 48]);
    evp_bytes_to_key(password.as_bytes(), &salt, iterations, &mut key_iv);

    let mut key = Zeroizing::new([0u8; 32]);
    let mut iv = Zeroizing::new([0u8; 16]);
    key.copy_from_slice(&key_iv[..32]);
    iv.copy_from_slice(&key_iv[32..]);
    key_iv.zeroize();

    let mut buf = Zeroizing::new([0u8; CIPHERTEXT_LEN]);
    buf.copy_from_slice(&raw[HEADER_LEN..]);

    let plaintext = Aes256CbcDec::new(&(*key).into(), &(*iv).into())
        .decrypt_padded::<Pkcs7>(buf.as_mut_slice())
        .map_err(|_| ShareError::DecryptFailed)?;
    if plaintext.len() != SHARE_LEN {
        return Err(ShareError::DecryptFailed);
    }
    let mut share = Zeroizing::new([0u8; SHARE_LEN]);
    share.copy_from_slice(plaintext);
    Ok(share)
}

/// Accept either the raw 64-byte file or its ASCII hex dump (128 hex chars,
/// whitespace ignored). Returns the 64 normalized bytes.
fn normalize_file(input: &[u8]) -> Result<Vec<u8>, ShareError> {
    if input.len() == PBE_FILE_LEN {
        return Ok(input.to_vec());
    }
    let trimmed: Vec<u8> = input
        .iter()
        .copied()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if trimmed.len() == PBE_FILE_LEN * 2 && trimmed.iter().all(|b| b.is_ascii_hexdigit()) {
        let text = std::str::from_utf8(&trimmed).map_err(|_| ShareError::BadLength)?;
        return hex::decode(text).map_err(|_| ShareError::BadLength);
    }
    Err(ShareError::BadLength)
}

/// Test-only counterpart of `decrypt_share`: builds a synthetic OpenSC `.pbe`
/// file (same EVP_BytesToKey MD5 + AES-256-CBC format) from a synthetic share.
/// Never compiled into release builds.
#[cfg(test)]
pub(crate) fn encrypt_pbe_for_test(
    share: &[u8; SHARE_LEN],
    password: &str,
    salt: &[u8; SALT_LEN],
) -> Vec<u8> {
    type Aes256CbcEnc = cbc::Encryptor<aes::Aes256>;
    let mut key_iv = Zeroizing::new([0u8; 48]);
    evp_bytes_to_key(password.as_bytes(), salt, OPEN_SC_ITERATIONS, &mut key_iv);
    let mut key = Zeroizing::new([0u8; 32]);
    let mut iv = Zeroizing::new([0u8; 16]);
    key.copy_from_slice(&key_iv[..32]);
    iv.copy_from_slice(&key_iv[32..]);
    let mut buf = [0u8; CIPHERTEXT_LEN];
    buf[..SHARE_LEN].copy_from_slice(share);
    let ct = Aes256CbcEnc::new(&(*key).into(), &(*iv).into())
        .encrypt_padded::<Pkcs7>(&mut buf, SHARE_LEN)
        .expect("AES-CBC encryption of 48-byte buffer cannot fail");
    let mut out = Vec::with_capacity(PBE_FILE_LEN);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(salt);
    out.extend_from_slice(ct);
    out
}

const MD5_INITIAL_STATE: [u32; 4] = [0x6745_2301, 0xefcd_ab89, 0x98ba_dcfe, 0x1032_5476];

/// MD5 of a single 16-byte digest (one padded 64-byte block). Uses the
/// audited compression function directly: the 10M-iteration KDF loop hashes
/// exactly 16 bytes each round, and this keeps it fast even in debug builds.
fn md5_16(input: &[u8; 16]) -> [u8; 16] {
    let mut block = [0u8; 64];
    block[..16].copy_from_slice(input);
    block[16] = 0x80; // padding start
    // Bit length = 128 (0x80) in little-endian u64 at offset 56.
    block[56] = 0x80;
    let mut state = MD5_INITIAL_STATE;
    md5::block_api::compress(&mut state, &[block]);
    let mut out = [0u8; 16];
    for (chunk, word) in out.chunks_exact_mut(4).zip(state.iter()) {
        chunk.copy_from_slice(&word.to_le_bytes());
    }
    out
}

/// OpenSSL `EVP_BytesToKey` for AES-256-CBC + MD5 with the given iteration
/// count, writing 32-byte key + 16-byte IV (48 bytes) into `out`.
fn evp_bytes_to_key(password: &[u8], salt: &[u8], iterations: u32, out: &mut [u8; 48]) {
    let mut prev = [0u8; 16];
    let mut have_prev = false;
    let mut filled = 0usize;
    while filled < out.len() {
        let mut hasher = Md5::new();
        if have_prev {
            hasher.update(prev);
        }
        hasher.update(password);
        hasher.update(salt);
        let finalized = hasher.finalize();
        let mut digest = [0u8; 16];
        digest.copy_from_slice(&finalized);
        for _ in 1..iterations {
            digest = md5_16(&digest);
        }
        let take = (out.len() - filled).min(16);
        out[filled..filled + take].copy_from_slice(&digest[..take]);
        filled += take;
        prev = digest;
        have_prev = true;
        digest.zeroize();
    }
    prev.zeroize();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Synthetic test vector (NOT a real DKEK share):
    /// share = 00 01 .. 1F, salt = 00 01 .. 07,
    /// password = "synthetic-test-password".
    /// Key/IV were derived with an independent EVP_BytesToKey implementation
    /// and cross-checked against OpenSSL's EVP_BytesToKey source; the
    /// ciphertext was produced with OpenSSL `enc -aes-256-cbc`.
    const SYNTHETIC_PBE_HEX: &str = concat!(
        "53616c7465645f5f0001020304050607",
        "37d3f2cf71a0454f7e73bfff64d9b2718cc6c5b68ceee15b913772f4432dc717",
        "7f3f1a7d999fb5a40932f646ae03b8e2"
    );
    /// Same synthetic share/password/salt encrypted with EVP_BytesToKey
    /// iteration count = 1 (OpenSSL `enc -md md5` legacy default), used only
    /// to exercise error paths without paying the 10M-iteration cost.
    const SYNTHETIC_PBE_ITER1_HEX: &str = concat!(
        "53616c7465645f5f0001020304050607",
        "b1dc469624293cf1c9cc5746fd9a759adf97b0671882e6484465546779456278",
        "ecc458beb6bdf5d868dbf7187a373755"
    );
    const SYNTHETIC_PASSWORD: &str = "synthetic-test-password";
    const SYNTHETIC_SHARE: [u8; 32] = [
        0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E,
        0x0F, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1A, 0x1B, 0x1C, 0x1D,
        0x1E, 0x1F,
    ];

    fn synthetic_file() -> Vec<u8> {
        hex::decode(SYNTHETIC_PBE_HEX).expect("valid fixture hex")
    }

    #[test]
    fn evp_bytes_to_key_single_iteration_matches_openssl() {
        // OpenSSL `enc -aes-256-cbc -md md5` without -iter (count=1):
        // key=AED59FF5...  iv=701598AB...
        let mut out = [0u8; 48];
        evp_bytes_to_key(
            SYNTHETIC_PASSWORD.as_bytes(),
            &[0, 1, 2, 3, 4, 5, 6, 7],
            1,
            &mut out,
        );
        assert_eq!(
            hex::encode(&out[..32]),
            "aed59ff5ef63b222c113bf2ec99d4ecc7cb07cc7350fa0227d664ba6d6d63130"
        );
        assert_eq!(hex::encode(&out[32..]), "701598ab319986a8f051cb3362305e12");
    }

    #[test]
    fn decrypts_synthetic_opensc_pbe_file() {
        let file = synthetic_file();
        let share = decrypt_share(&file, SYNTHETIC_PASSWORD).expect("synthetic vector decrypts");
        assert_eq!(&share[..], &SYNTHETIC_SHARE);
    }

    #[test]
    fn accepts_hex_text_representation() {
        let spaced = format!(
            "  {}\n{}  ",
            &SYNTHETIC_PBE_HEX[..64],
            &SYNTHETIC_PBE_HEX[64..]
        );
        let normalized = normalize_file(spaced.as_bytes()).expect("hex text normalizes");
        assert_eq!(normalized, synthetic_file());
    }

    #[test]
    fn iteration_one_fixture_decrypts_and_rejects_wrong_input() {
        let file = hex::decode(SYNTHETIC_PBE_ITER1_HEX).expect("valid fixture hex");
        let share = decrypt_share_with_iterations(&file, SYNTHETIC_PASSWORD, 1)
            .expect("iter-1 synthetic vector decrypts");
        assert_eq!(&share[..], &SYNTHETIC_SHARE);
        assert_eq!(
            decrypt_share_with_iterations(&file, "wrong-password", 1),
            Err(ShareError::DecryptFailed)
        );
        let mut corrupt = file.clone();
        *corrupt.last_mut().expect("non-empty") ^= 0x01;
        assert_eq!(
            decrypt_share_with_iterations(&corrupt, SYNTHETIC_PASSWORD, 1),
            Err(ShareError::DecryptFailed)
        );
    }

    #[test]
    fn rejects_bad_shapes_magic_and_empty_password() {
        let file = synthetic_file();
        assert_eq!(decrypt_share(&[], SYNTHETIC_PASSWORD), Err(ShareError::BadLength));
        assert_eq!(
            decrypt_share(&file[..63], SYNTHETIC_PASSWORD),
            Err(ShareError::BadLength)
        );
        assert_eq!(
            decrypt_share(&vec![0u8; 64], SYNTHETIC_PASSWORD),
            Err(ShareError::BadMagic)
        );
        assert_eq!(
            decrypt_share(&file, ""),
            Err(ShareError::EmptyPassword)
        );
        assert_eq!(
            decrypt_share("zz".repeat(64).as_bytes(), SYNTHETIC_PASSWORD),
            Err(ShareError::BadLength)
        );
    }
}
