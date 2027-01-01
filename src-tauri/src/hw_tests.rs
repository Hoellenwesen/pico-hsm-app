//! Hardware tests for the connected Pico HSM development device.
//!
//! Every test here is `#[ignore]` so normal `cargo test` never touches a card.
//! Run explicitly with `PICO_HSM_HW_TEST=1 cargo test --lib hw_tests -- --ignored --nocapture`.
//! Hardware access and each DKEK/state-changing operation require explicit
//! user approval per the project rules; only the approved scope may run.

#![cfg(test)]

fn hw_enabled() -> bool {
    std::env::var("PICO_HSM_HW_TEST").as_deref() == Ok("1")
}

/// Synthetic OpenSC `.pbe` fixture (not a real DKEK share).
const SYNTHETIC_PBE_HEX: &str = concat!(
    "53616c7465645f5f0001020304050607",
    "37d3f2cf71a0454f7e73bfff64d9b2718cc6c5b68ceee15b913772f4432dc717",
    "7f3f1a7d999fb5a40932f646ae03b8e2"
);
const SYNTHETIC_PASSWORD: &str = "synthetic-test-password";

const SYNTHETIC_PBE_ITER1_HEX: &str = concat!(
    "53616c7465645f5f0001020304050607",
    "b1dc469624293cf1c9cc5746fd9a759adf97b0671882e6484465546779456278",
    "ecc458beb6bdf5d868dbf7187a373755"
);

fn synthetic_pbe() -> Vec<u8> {
    hex::decode(SYNTHETIC_PBE_HEX).expect("valid synthetic fixture")
}

/// Command-level validation runs before any PC/SC access (fake reader name).
#[test]
fn command_rejects_bad_share_file_and_password_before_device_access() {
    let err = crate::device::import_dkek_share_file(
        "NoSuchReader".to_string(),
        0,
        vec![0u8; 64],
        SYNTHETIC_PASSWORD.to_string(),
        None,
    )
    .expect_err("bad magic must fail before device access");
    assert_eq!(err.code, "BadShareFile");

    let wrong_pw_file = hex::decode(SYNTHETIC_PBE_ITER1_HEX).expect("valid fixture");
    let err = crate::device::import_dkek_share_file(
        "NoSuchReader".to_string(),
        0,
        wrong_pw_file,
        "definitely-wrong-password".to_string(),
        None,
    )
    .expect_err("wrong password must fail before device access");
    assert_eq!(err.code, "BadSharePassword");
}

fn reader() -> String {
    crate::device::list_readers()
        .expect("list_readers")
        .into_iter()
        .next()
        .expect("no smartcard reader found")
}

/// Read-only device/DKEK probe (no state changes, no PIN attempt).
#[test]
#[ignore = "hardware: read-only probe of connected Pico HSM; set PICO_HSM_HW_TEST=1"]
fn hw_probe_readonly() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware probe");
        return;
    }
    let readers = crate::device::list_readers().expect("list_readers");
    println!("readers: {readers:?}");
    let reader = reader();

    match crate::device::card_status(reader.clone()) {
        Ok(s) => println!("card_status: reader={} protocol={} atr={}", s.reader, s.protocol, s.atr_hex),
        Err(e) => println!("card_status error: {} / {}", e.code, e.message),
    }
    match crate::device::get_platform_info(reader.clone()) {
        Ok(p) => println!(
            "platform: platform={} product={} version={} board_hex={} raw={}",
            p.platform, p.product, p.version, p.board_hex, p.raw_hex
        ),
        Err(e) => println!("platform error: {} / {}", e.code, e.message),
    }
    match crate::device::get_version(reader.clone()) {
        Ok(v) => println!("version: display={} opts_hex={}", v.display, v.opts_hex),
        Err(e) => println!("version error: {} / {}", e.code, e.message),
    }
    for domain in 0u8..16 {
        match crate::device::dkek_status(reader.clone(), domain, None) {
            Ok(s) => println!(
                "dkek domain {domain}: total={} remaining={} kcv={} xkek={}",
                s.total, s.remaining, s.kcv_hex, s.has_xkek
            ),
            Err(e) => println!("dkek domain {domain}: error {} / {}", e.code, e.message),
        }
    }
}

/// Issue #7 end-to-end (no-op-safe) device check: send the synthetic OpenSC
/// `.pbe` share through the new command to a COMPLETE domain 0. The firmware
/// must reject it with SW=6986 and must not change domain state.
///
/// SAFETY GUARD: refuses to run unless domain 0 reports complete
/// (`total > 0 && remaining == 0`). Only one share-import APDU is sent, with
/// no PIN and synthetic share bytes; no flash_commit path is reachable.
#[test]
#[ignore = "hardware: one share-import attempt to complete domain 0 (expected SW=6986 no-op); requires explicit approval + PICO_HSM_HW_TEST=1"]
fn hw_import_opensc_pbe_on_complete_domain_is_rejected_noop() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware test");
        return;
    }
    let reader = reader();
    let before = crate::device::dkek_status(reader.clone(), 0, None).expect("dkek_status before");
    println!(
        "domain 0 before: total={} remaining={} kcv={} xkek={}",
        before.total, before.remaining, before.kcv_hex, before.has_xkek
    );
    assert!(
        before.total > 0 && before.remaining == 0,
        "refusing DKEK write path: domain 0 is not complete (total={}, remaining={})",
        before.total,
        before.remaining
    );

    let result =
        crate::device::import_dkek_share_file(reader.clone(), 0, synthetic_pbe(), SYNTHETIC_PASSWORD.to_string(), None);
    match &result {
        Ok(s) => panic!(
            "unexpected success on complete domain 0 (total={} remaining={})",
            s.total, s.remaining
        ),
        Err(e) => {
            println!("import_dkek_share_file rejected: code={} message={}", e.code, e.message);
            assert_eq!(e.code, "DkekComplete", "expected SW=6986 mapped to DkekComplete");
        }
    }

    let after = crate::device::dkek_status(reader.clone(), 0, None).expect("dkek_status after");
    println!(
        "domain 0 after:  total={} remaining={} kcv={} xkek={}",
        after.total, after.remaining, after.kcv_hex, after.has_xkek
    );
    assert_eq!(after.total, before.total);
    assert_eq!(after.remaining, before.remaining);
    assert_eq!(after.kcv_hex, before.kcv_hex);
    assert_eq!(after.has_xkek, before.has_xkek);
}

/// Runtime-generated synthetic test PINs; never printed or persisted.
fn synthetic_test_pins() -> (String, String) {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x1234_5678_9ABC_DEF0);
    let mixed = nanos
        .rotate_left(23)
        ^ ((std::process::id() as u64) << 32)
        ^ 0x9E37_79B9_7F4A_7C15;
    let user_pin = format!("{:06}", (mixed % 900_000) + 100_000);
    let so_pin = format!("{:016X}", mixed.rotate_left(17) ^ 0xA5A5_5A5A_1234_5678);
    (user_pin, so_pin)
}

/// APPROVED issue #7 hardware test: one INITIALIZE/wipe with DKEK share
/// count 2, then import two synthetic OpenSC `.pbe` shares through
/// `import_dkek_share_file` and verify state transitions + KCV.
///
/// Side effects: wipes all device keys/certs/PINs/DKEK; leaves the device
/// initialized with runtime-generated synthetic test PINs and a test DKEK
/// (shares 0x11*32 and 0x22*32, password "synthetic-test-password").
/// Never prints or persists the generated PINs. Stop on first failure.
#[test]
#[ignore = "hardware: APPROVED one INITIALIZE + two DKEK share imports (#7); set PICO_HSM_HW_TEST=1"]
fn hw_issue7_reset_init_and_import_two_opensc_pbe_shares() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware test");
        return;
    }
    use sha2::{Digest, Sha256};

    let reader = reader();
    let platform = crate::device::get_platform_info(reader.clone()).expect("platform");
    let version = crate::device::get_version(reader.clone()).expect("version");
    println!(
        "device before reset: {} {} fw {}",
        platform.platform, platform.product, version.display
    );
    match crate::device::dkek_status(reader.clone(), 0, None) {
        Ok(s) => println!(
            "domain 0 before reset: total={} remaining={} kcv={} xkek={}",
            s.total, s.remaining, s.kcv_hex, s.has_xkek
        ),
        Err(e) => println!("domain 0 before reset: {} / {}", e.code, e.message),
    }

    let (user_pin, so_pin) = synthetic_test_pins();
    let init_msg = crate::device::init_device(
        reader.clone(),
        user_pin.clone(),
        so_pin.clone(),
        3,
        Some(2),
        false,
        None,
    )
    .expect("INITIALIZE failed — stopping without retry");
    println!("INITIALIZE (DKEK slots=2): {init_msg}");

    let after_init = crate::device::dkek_status(reader.clone(), 0, None).expect("status after init");
    println!(
        "domain 0 after init: total={} remaining={} kcv={} xkek={}",
        after_init.total, after_init.remaining, after_init.kcv_hex, after_init.has_xkek
    );
    assert_eq!(after_init.total, 2, "expected 2 configured shares");
    assert_eq!(after_init.remaining, 2, "expected 2 pending shares");

    // Synthetic OpenSC .pbe shares (not secret material).
    const TEST_PASSWORD: &str = "synthetic-test-password";
    let share1 = [0x11u8; 32];
    let share2 = [0x22u8; 32];
    let pbe1 = crate::dkek_share::encrypt_pbe_for_test(
        &share1,
        TEST_PASSWORD,
        &[0xA1, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08],
    );
    let pbe2 = crate::dkek_share::encrypt_pbe_for_test(
        &share2,
        TEST_PASSWORD,
        &[0xB1, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08],
    );
    println!("generated synthetic .pbe fixtures: {} / {} bytes", pbe1.len(), pbe2.len());

    // Pre-import negatives: decrypt fails before any PC/SC access.
    let err = crate::device::import_dkek_share_file(
        reader.clone(),
        0,
        pbe1.clone(),
        "wrong-password".to_string(),
        Some(user_pin.clone()),
    )
    .expect_err("wrong password must be rejected");
    println!("wrong-password rejection: {} / {}", err.code, err.message);
    assert_eq!(err.code, "BadSharePassword");

    let err = crate::device::import_dkek_share_file(
        reader.clone(),
        0,
        vec![0u8; 64],
        TEST_PASSWORD.to_string(),
        Some(user_pin.clone()),
    )
    .expect_err("bad magic must be rejected");
    println!("bad-file rejection: {} / {}", err.code, err.message);
    assert_eq!(err.code, "BadShareFile");

    let still = crate::device::dkek_status(reader.clone(), 0, None).expect("status after negatives");
    assert_eq!((still.total, still.remaining), (2, 2));

    // DKEK write operation #1 (approved): first synthetic share.
    let res1 = crate::device::import_dkek_share_file(
        reader.clone(),
        0,
        pbe1,
        TEST_PASSWORD.to_string(),
        Some(user_pin.clone()),
    )
    .expect("share 1 import failed — stopping without retry");
    println!(
        "after share 1: total={} remaining={} kcv={}",
        res1.total, res1.remaining, res1.kcv_hex
    );
    assert_eq!((res1.total, res1.remaining), (2, 1));
    let check1 = crate::device::dkek_status(reader.clone(), 0, None).expect("status after share 1");
    assert_eq!((check1.total, check1.remaining), (2, 1));

    // DKEK write operation #2 (approved): second/final synthetic share.
    let res2 = crate::device::import_dkek_share_file(
        reader.clone(),
        0,
        pbe2,
        TEST_PASSWORD.to_string(),
        Some(user_pin.clone()),
    )
    .expect("share 2 import failed — stopping without retry");
    println!(
        "after share 2: total={} remaining={} kcv={}",
        res2.total, res2.remaining, res2.kcv_hex
    );
    assert_eq!((res2.total, res2.remaining), (2, 0));

    let mut dkek = [0u8; 32];
    for i in 0..32 {
        dkek[i] = share1[i] ^ share2[i];
    }
    let digest = Sha256::digest(dkek);
    let expected_kcv = hex::encode(&digest[..8]).to_uppercase();
    println!("expected KCV from XOR(share1, share2): {expected_kcv}");
    assert_eq!(res2.kcv_hex, expected_kcv, "device KCV must match independent XOR/SHA-256");

    let final_status = crate::device::dkek_status(reader.clone(), 0, None).expect("status after share 2");
    println!(
        "domain 0 final readback: total={} remaining={} kcv={} xkek={}",
        final_status.total, final_status.remaining, final_status.kcv_hex, final_status.has_xkek
    );
    assert_eq!((final_status.total, final_status.remaining), (2, 0));
    println!("issue #7 reset/init/2-share import test: OK (test PINs not printed)");
}

fn report_wrap(reader: &str, id: u8, user_pin: &str, label: &str) {
    match crate::device::wrap_key(reader.to_string(), id, Some(user_pin.to_string())) {
        Ok(blob) => {
            println!("wrap [{label}] key id={id}: OK blob_len={} bytes", blob.len() / 2);
            // Never print or retain the wrapped blob.
            drop(blob);
        }
        Err(e) => println!(
            "wrap [{label}] key id={id}: ERR code={} message={}",
            e.code, e.message
        ),
    }
}

/// APPROVED issue #8 matrix: reset once with DKEK slots=1, import one synthetic
/// share (domain 0 complete 1/1), generate three keys (EC custom+counter,
/// EC default/unlimited, RSA-2048 custom+counter), attempt wrap on each.
///
/// Side effects: wipes all existing test data; leaves device with test DKEK
/// (share 0x11×32, 1/1), three test keys and runtime-generated synthetic test
/// PINs (never printed/persisted). Stops on unexpected init/import/keygen
/// failure; wrap errors are recorded (that is the observation under test).
#[test]
#[ignore = "hardware: APPROVED issue #8 matrix (1 INITIALIZE + 1 share import + 3 keygens + 3 wraps); set PICO_HSM_HW_TEST=1"]
fn hw_issue8_wrap_domain_matrix() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware test");
        return;
    }
    use sha2::{Digest, Sha256};

    let reader = reader();
    let platform = crate::device::get_platform_info(reader.clone()).expect("platform");
    let version = crate::device::get_version(reader.clone()).expect("version");
    println!(
        "device: {} {} fw {}",
        platform.platform, platform.product, version.display
    );
    match crate::device::dkek_status(reader.clone(), 0, None) {
        Ok(s) => println!(
            "domain 0 before reset: total={} remaining={} kcv={}",
            s.total, s.remaining, s.kcv_hex
        ),
        Err(e) => println!("domain 0 before reset: {} / {}", e.code, e.message),
    }

    let (user_pin, so_pin) = synthetic_test_pins();
    let init_msg = crate::device::init_device(
        reader.clone(),
        user_pin.clone(),
        so_pin.clone(),
        3,
        Some(1),
        false,
        None,
    )
    .expect("INITIALIZE failed — stopping without retry");
    println!("INITIALIZE (DKEK slots=1): {init_msg}");

    let s0 = crate::device::dkek_status(reader.clone(), 0, None).expect("status after init");
    println!(
        "domain 0 after init: total={} remaining={} kcv={}",
        s0.total, s0.remaining, s0.kcv_hex
    );
    assert_eq!((s0.total, s0.remaining), (1, 1));

    let share = [0x11u8; 32];
    let s1 = crate::device::dkek_import_share(
        reader.clone(),
        0,
        hex::encode(share).to_uppercase(),
        Some(user_pin.clone()),
    )
    .expect("share import failed — stopping without retry");
    let digest = Sha256::digest(share);
    let expected_kcv = hex::encode(&digest[..8]).to_uppercase();
    println!(
        "domain 0 after share import: total={} remaining={} kcv={} expected_kcv={}",
        s1.total, s1.remaining, s1.kcv_hex, expected_kcv
    );
    assert_eq!((s1.total, s1.remaining), (1, 0));
    assert_eq!(s1.kcv_hex, expected_kcv);

    // Key A: EC P-256, custom purposes incl. Wrap/Unwrap, usage counter = 1.
    let key_a = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("repro_ec_custom".to_string()),
        Some(user_pin.clone()),
        Some(1),
        Some(vec![0x73, 0x80, 0x92, 0x93]),
        None,
    )
    .expect("EC custom key generation failed — stopping");
    println!("generated EC custom key: id={} ({})", key_a.id, key_a.message);
    report_wrap(
        &reader,
        key_a.id,
        &user_pin,
        "EC P-256 custom [0x73,0x80,0x92,0x93], counter=1",
    );

    // Key B: EC P-256, default/unrestricted purposes, unlimited counter.
    let key_b = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("repro_ec_default".to_string()),
        Some(user_pin.clone()),
        None,
        None,
        None,
    )
    .expect("EC default key generation failed — stopping");
    println!("generated EC default key: id={} ({})", key_b.id, key_b.message);
    report_wrap(&reader, key_b.id, &user_pin, "EC P-256 default, unlimited");

    // Key C: RSA-2048, exact reporter custom purposes + usage counter = 1.
    let key_c = crate::device::gen_rsa(
        reader.clone(),
        2048,
        Some("repro_rsa_custom".to_string()),
        Some(user_pin.clone()),
        Some(1),
        Some(vec![0x33, 0x43, 0x22, 0x23, 0x92, 0x93]),
        None,
    )
    .expect("RSA-2048 custom key generation failed — stopping");
    println!("generated RSA-2048 custom key: id={} ({})", key_c.id, key_c.message);
    report_wrap(
        &reader,
        key_c.id,
        &user_pin,
        "RSA-2048 custom [0x33,0x43,0x22,0x23,0x92,0x93], counter=1",
    );

    let final_status = crate::device::dkek_status(reader.clone(), 0, None).expect("status final");
    println!(
        "domain 0 final: total={} remaining={} kcv={}",
        final_status.total, final_status.remaining, final_status.kcv_hex
    );
    println!("issue #8 wrap matrix finished (no PINs or blobs printed)");
}

/// APPROVED multi-domain feature test: reset with key-domain slots=2, verify
/// slot enumeration, create/complete domain 0 and domain 1 with different
/// synthetic shares, generate EC keys assigned to each domain and wrap both,
/// generate an AES key assigned to domain 1 (no wrap - needs button press),
/// and verify a key-domain slot that was not reserved is refused.
///
/// Side effects: wipes existing test data; leaves device with two complete
/// test domains (shares 0x11×32 and 0x22×32), test keys and runtime PINs
/// (never printed/persisted).
#[test]
#[ignore = "hardware: APPROVED multi-domain test (1 INITIALIZE with 2 key-domain slots + 2 domain setups + 2 share imports + 3 keygens + 2 wraps); set PICO_HSM_HW_TEST=1"]
fn hw_key_domains_multi_domain_and_key_selection() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware test");
        return;
    }
    use sha2::{Digest, Sha256};

    let reader = reader();
    let (user_pin, so_pin) = synthetic_test_pins();
    let init_msg = crate::device::init_device(
        reader.clone(),
        user_pin.clone(),
        so_pin.clone(),
        3,
        None,
        false,
        Some(2),
    )
    .expect("INITIALIZE with key-domain slots=2 failed — stopping");
    println!("INITIALIZE (key-domain slots=2): {init_msg}");

    let domains = crate::device::list_key_domains(reader.clone()).expect("list_key_domains after init");
    println!(
        "slots after init: {}",
        domains
            .iter()
            .map(|d| format!("{}={}", d.domain, d.state))
            .collect::<Vec<_>>()
            .join(" ")
    );
    assert_eq!(domains[0].state, "unconfigured");
    assert_eq!(domains[1].state, "unconfigured");
    for d in &domains[2..] {
        assert_eq!(d.state, "absent");
    }

    // Domain 0: 1 share (0x11×32).
    let d0 = crate::device::dkek_setup_domain(reader.clone(), 0, 1, Some(user_pin.clone()))
        .expect("domain 0 setup failed");
    println!("domain 0 setup: total={} remaining={}", d0.total, d0.remaining);
    assert_eq!((d0.total, d0.remaining), (1, 1));
    let share0 = [0x11u8; 32];
    let s0 = crate::device::dkek_import_share(
        reader.clone(),
        0,
        hex::encode(share0),
        Some(user_pin.clone()),
    )
    .expect("domain 0 share import failed");
    let kcv0 = hex::encode(&Sha256::digest(share0)[..8]).to_uppercase();
    println!("domain 0 after import: total={} remaining={} kcv={} expected={}", s0.total, s0.remaining, s0.kcv_hex, kcv0);
    assert_eq!((s0.total, s0.remaining), (1, 0));
    assert_eq!(s0.kcv_hex, kcv0);

    // Domain 1: 1 different share (0x22×32).
    let d1 = crate::device::dkek_setup_domain(reader.clone(), 1, 1, Some(user_pin.clone()))
        .expect("domain 1 setup failed");
    println!("domain 1 setup: total={} remaining={}", d1.total, d1.remaining);
    assert_eq!((d1.total, d1.remaining), (1, 1));
    let share1 = [0x22u8; 32];
    let s1 = crate::device::dkek_import_share(
        reader.clone(),
        1,
        hex::encode(share1),
        Some(user_pin.clone()),
    )
    .expect("domain 1 share import failed");
    let kcv1 = hex::encode(&Sha256::digest(share1)[..8]).to_uppercase();
    println!("domain 1 after import: total={} remaining={} kcv={} expected={}", s1.total, s1.remaining, s1.kcv_hex, kcv1);
    assert_eq!((s1.total, s1.remaining), (1, 0));
    assert_eq!(s1.kcv_hex, kcv1);
    assert_ne!(kcv0, kcv1);

    let domains2 = crate::device::list_key_domains(reader.clone()).expect("list_key_domains after setup");
    for d in &domains2[..2] {
        assert_eq!(d.state, "configured");
        assert_eq!((d.total, d.remaining), (1, 0));
    }
    assert_eq!(domains2[2].state, "absent");

    // Unreserved slot must be refused by validation before keygen.
    let err = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("bad_domain".to_string()),
        Some(user_pin.clone()),
        None,
        None,
        Some(2),
    )
    .expect_err("unreserved key-domain slot must be refused");
    println!("unreserved slot refusal: {} / {}", err.code, err.message);
    assert_eq!(err.code, "BadDomain");

    // Key in domain 0.
    let key0 = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("dom0_ec".to_string()),
        Some(user_pin.clone()),
        None,
        None,
        Some(0),
    )
    .expect("EC key generation in domain 0 failed");
    println!("generated EC key in domain 0: id={} ({})", key0.id, key0.message);
    match crate::device::wrap_key(reader.clone(), key0.id, Some(user_pin.clone())) {
        Ok(blob) => println!("wrap [domain 0 EC] key id={}: OK blob_len={} bytes", key0.id, blob.len() / 2),
        Err(e) => panic!("wrap of domain 0 key failed: {} / {}", e.code, e.message),
    }

    // Key in domain 1.
    let key1 = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("dom1_ec".to_string()),
        Some(user_pin.clone()),
        None,
        None,
        Some(1),
    )
    .expect("EC key generation in domain 1 failed");
    println!("generated EC key in domain 1: id={} ({})", key1.id, key1.message);
    match crate::device::wrap_key(reader.clone(), key1.id, Some(user_pin.clone())) {
        Ok(blob) => println!("wrap [domain 1 EC] key id={}: OK blob_len={} bytes", key1.id, blob.len() / 2),
        Err(e) => panic!("wrap of domain 1 key failed: {} / {}", e.code, e.message),
    }

    // AES in domain 1: tests metadata APDU acceptance; wrap needs button press,
    // so only generation is checked here.
    let aes1 = crate::device::gen_aes(
        reader.clone(),
        128,
        Some("dom1_aes".to_string()),
        Some(user_pin.clone()),
        Some(1),
    )
    .expect("AES key generation in domain 1 failed");
    println!("generated AES-128 key in domain 1: id={} ({})", aes1.id, aes1.message);

    println!("multi-domain/key-selection test: OK (no PINs or blobs present in log)");
}

/// APPROVED automated cross-domain restore test:
/// 1. init slots=2, create domain 0 (share 0x11×32) and domain 1 (share 0x22×32),
///    generate EC keys in both domains and wrap them (blobs kept in memory only);
/// 2. initialize again with slots=2, recreate the two domains with the shares
///    SWAPPED (domain 0 gets 0x22×32, domain 1 gets 0x11×32);
/// 3. unwrap both blobs: firmware must auto-match each DKEK to the swapped
///    domain and store the matched domain in the key metadata;
/// 4. wrap the restored keys again: success proves the metadata domain matches
///    the swapped domain (wrong/unset domain would fail with SW=6A88).
///
/// Side effects: two wipes/INITIALIZE, four domain setups, four share imports,
/// two EC key generations, six wrap/unwrap operations. Runtime synthetic PINs
/// and wrapped blobs are never printed or persisted.
#[test]
#[ignore = "hardware: APPROVED cross-domain restore/swap test (2 INITIALIZE + 4 domain setups + 4 share imports + 2 keygens + 6 wrap/unwrap ops); set PICO_HSM_HW_TEST=1"]
fn hw_key_domains_restore_swap_automation() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware test");
        return;
    }
    use sha2::{Digest, Sha256};

    let reader = reader();
    let kcv_a = hex::encode(&Sha256::digest([0x11u8; 32])[..8]).to_uppercase();
    let kcv_b = hex::encode(&Sha256::digest([0x22u8; 32])[..8]).to_uppercase();

    // Phase A: domain 0 = A, domain 1 = B.
    let (pin_a, so_pin_a) = synthetic_test_pins();
    crate::device::init_device(reader.clone(), pin_a.clone(), so_pin_a, 3, None, false, Some(2))
        .expect("phase A INITIALIZE failed");
    println!("phase A INITIALIZE (slots=2): OK");
    for (domain, share) in [(0u8, [0x11u8; 32]), (1u8, [0x22u8; 32])] {
        let s = crate::device::dkek_setup_domain(reader.clone(), domain, 1, Some(pin_a.clone()))
            .expect("phase A domain setup failed");
        assert_eq!((s.total, s.remaining), (1, 1));
        let s = crate::device::dkek_import_share(
            reader.clone(),
            domain,
            hex::encode(share),
            Some(pin_a.clone()),
        )
        .expect("phase A share import failed");
        assert_eq!((s.total, s.remaining), (1, 0));
        let expected = if domain == 0 { &kcv_a } else { &kcv_b };
        assert_eq!(&s.kcv_hex, expected);
        println!("phase A domain {domain}: complete kcv={}", s.kcv_hex);
    }

    let key_a = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("swap_dom0".to_string()),
        Some(pin_a.clone()),
        None,
        None,
        Some(0),
    )
    .expect("phase A EC key domain 0 generation failed");
    let blob_a = crate::device::wrap_key(reader.clone(), key_a.id, Some(pin_a.clone()))
        .expect("phase A wrap domain 0 failed");
    println!("phase A wrapped domain 0 key id={} (len {} bytes)", key_a.id, blob_a.len() / 2);

    let key_b = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("swap_dom1".to_string()),
        Some(pin_a.clone()),
        None,
        None,
        Some(1),
    )
    .expect("phase A EC key domain 1 generation failed");
    let blob_b = crate::device::wrap_key(reader.clone(), key_b.id, Some(pin_a.clone()))
        .expect("phase A wrap domain 1 failed");
    println!("phase A wrapped domain 1 key id={} (len {} bytes)", key_b.id, blob_b.len() / 2);

    // Phase B: reset and swap shares across domain indices.
    let (pin_b, so_pin_b) = synthetic_test_pins();
    crate::device::init_device(reader.clone(), pin_b.clone(), so_pin_b, 3, None, false, Some(2))
        .expect("phase B INITIALIZE failed");
    println!("phase B INITIALIZE (slots=2, wiped): OK");
    for (domain, share) in [(0u8, [0x22u8; 32]), (1u8, [0x11u8; 32])] {
        let s = crate::device::dkek_setup_domain(reader.clone(), domain, 1, Some(pin_b.clone()))
            .expect("phase B domain setup failed");
        assert_eq!((s.total, s.remaining), (1, 1));
        let s = crate::device::dkek_import_share(
            reader.clone(),
            domain,
            hex::encode(share),
            Some(pin_b.clone()),
        )
        .expect("phase B share import failed");
        assert_eq!((s.total, s.remaining), (1, 0));
        let expected = if domain == 0 { &kcv_b } else { &kcv_a };
        assert_eq!(&s.kcv_hex, expected);
        println!("phase B domain {domain}: complete kcv={}", s.kcv_hex);
    }

    // Unwrap: blob A (wrapped with KCV A) must match domain 1; blob B domain 0.
    let restored_a = crate::device::unwrap_key(reader.clone(), 1, blob_a, Some(pin_b.clone()))
        .expect("unwrap of blob A failed");
    println!("phase B unwrap blob A -> id 1: {restored_a}");
    let restored_b = crate::device::unwrap_key(reader.clone(), 2, blob_b, Some(pin_b.clone()))
        .expect("unwrap of blob B failed");
    println!("phase B unwrap blob B -> id 2: {restored_b}");

    // Re-wrap restored keys: only works if metadata key domain matches the
    // swapped domain that holds the matching DKEK.
    match crate::device::wrap_key(reader.clone(), 1, Some(pin_b.clone())) {
        Ok(blob) => println!("phase B re-wrap id 1 (KCV A -> domain 1): OK len={} bytes", blob.len() / 2),
        Err(e) => panic!(
            "re-wrap of restored id 1 failed (domain metadata auto-match wrong?): {} / {}",
            e.code, e.message
        ),
    }
    match crate::device::wrap_key(reader.clone(), 2, Some(pin_b.clone())) {
        Ok(blob) => println!("phase B re-wrap id 2 (KCV B -> domain 0): OK len={} bytes", blob.len() / 2),
        Err(e) => panic!(
            "re-wrap of restored id 2 failed (domain metadata auto-match wrong?): {} / {}",
            e.code, e.message
        ),
    }

    // `list_key_domains` is unauthenticated: KCV reads zero without a login
    // (the import responses above already verified both KCVs), so only verify
    // slot state/counts here.
    let domains = crate::device::list_key_domains(reader.clone()).expect("list_key_domains final");
    println!(
        "final slots: 0={} total={} remaining={}  1={} total={} remaining={}",
        domains[0].state, domains[0].total, domains[0].remaining,
        domains[1].state, domains[1].total, domains[1].remaining
    );
    for d in &domains[..2] {
        assert_eq!(d.state, "configured");
        assert_eq!((d.total, d.remaining), (1, 0));
    }
    for d in &domains[2..] {
        assert_eq!(d.state, "absent");
    }
    println!("cross-domain restore/swap automation: OK (no PINs or blobs printed)");
}

/// APPROVED key-domain lifecycle test: reset with key-domain slots=3, create
/// domains 0 and 1 (shares 0x11/0x22), generate EC key in domain 0, clear
/// domain 0 shares (wrap must then fail 6A88/NoDkekDomain), re-import share to
/// complete it (wrap succeeds again), refuse deleting domain 0 while a key
/// references it (DomainInUse), delete empty domain 1 (success; slot becomes
/// unconfigured), delete unconfigured slot 2 (refused), then re-create domain 1
/// and import a share (slot reusable).
#[test]
#[ignore = "hardware: APPROVED key-domain lifecycle test (1 INITIALIZE + 4 domain setups + 4 share imports + 1 keygen + 3 wraps + 1 clear + 2 delete-domain ops); set PICO_HSM_HW_TEST=1"]
fn hw_key_domains_lifecycle_automation() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware test");
        return;
    }
    use sha2::{Digest, Sha256};

    let reader = reader();
    let (pin, so_pin) = synthetic_test_pins();
    crate::device::init_device(reader.clone(), pin.clone(), so_pin, 3, None, false, Some(3))
        .expect("INITIALIZE slots=3 failed");
    println!("INITIALIZE (slots=3): OK");

    let share_a = [0x11u8; 32];
    let share_b = [0x22u8; 32];
    let kcv_a = hex::encode(&Sha256::digest(share_a)[..8]).to_uppercase();
    let kcv_b = hex::encode(&Sha256::digest(share_b)[..8]).to_uppercase();

    for (domain, share, kcv) in [
        (0u8, share_a, &kcv_a),
        (1u8, share_b, &kcv_b),
    ] {
        let s = crate::device::dkek_setup_domain(reader.clone(), domain, 1, Some(pin.clone()))
            .expect("domain setup failed");
        assert_eq!((s.total, s.remaining), (1, 1));
        let s = crate::device::dkek_import_share(
            reader.clone(),
            domain,
            hex::encode(share),
            Some(pin.clone()),
        )
        .expect("share import failed");
        assert_eq!((s.total, s.remaining), (1, 0));
        assert_eq!(&s.kcv_hex, kcv);
        println!("domain {domain} complete kcv={}", s.kcv_hex);
    }

    let key = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("lifecycle_key".to_string()),
        Some(pin.clone()),
        None,
        None,
        Some(0),
    )
    .expect("EC key generation in domain 0 failed");
    println!("generated EC key ID {} in domain 0", key.id);
    match crate::device::wrap_key(reader.clone(), key.id, Some(pin.clone())) {
        Ok(blob) => println!("initial wrap domain 0 key: OK len={} bytes", blob.len() / 2),
        Err(e) => panic!("initial wrap failed: {} / {}", e.code, e.message),
    }

    // Clear shares of domain 0 -> incomplete; wrap must be refused with 6A88.
    let cleared = crate::device::dkek_clear_domain(reader.clone(), 0, Some(pin.clone()))
        .expect("dkek_clear_domain failed");
    println!(
        "cleared domain 0: total={} remaining={} kcv={}",
        cleared.total, cleared.remaining, cleared.kcv_hex
    );
    assert_eq!((cleared.total, cleared.remaining), (1, 1));
    match crate::device::wrap_key(reader.clone(), key.id, Some(pin.clone())) {
        Ok(_) => panic!("wrap unexpectedly succeeded after clearing domain DKEK"),
        Err(e) => {
            println!("wrap after clear rejected: {} / {}", e.code, e.message);
            assert_eq!(e.code, "NoDkekDomain");
        }
    }

    // Re-import share: domain complete again; wrap succeeds again.
    let reimport = crate::device::dkek_import_share(
        reader.clone(),
        0,
        hex::encode(share_a),
        Some(pin.clone()),
    )
    .expect("re-import after clear failed");
    println!(
        "re-import domain 0: total={} remaining={} kcv={}",
        reimport.total, reimport.remaining, reimport.kcv_hex
    );
    assert_eq!((reimport.total, reimport.remaining), (1, 0));
    assert_eq!(reimport.kcv_hex, kcv_a);
    match crate::device::wrap_key(reader.clone(), key.id, Some(pin.clone())) {
        Ok(blob) => println!("wrap after re-import: OK len={} bytes", blob.len() / 2),
        Err(e) => panic!("wrap after re-import failed: {} / {}", e.code, e.message),
    }

    // Delete domain 0 with key -> refused DomainInUse.
    match crate::device::dkek_delete_domain(reader.clone(), 0, Some(pin.clone())) {
        Ok(_) => panic!("deleting domain with key unexpectedly succeeded"),
        Err(e) => {
            println!("delete domain 0 with key rejected: {} / {}", e.code, e.message);
            assert_eq!(e.code, "DomainInUse");
        }
    }
    let after_refuse = crate::device::dkek_status(reader.clone(), 0, None).expect("domain 0 status");
    assert_eq!((after_refuse.total, after_refuse.remaining), (1, 0));

    // Delete empty domain 1 -> success; slot becomes unconfigured.
    let msg = crate::device::dkek_delete_domain(reader.clone(), 1, Some(pin.clone()))
        .expect("delete empty domain 1 failed");
    println!("delete domain 1: {msg}");
    let domains = crate::device::list_key_domains(reader.clone()).expect("list after delete");
    assert_eq!(domains[1].state, "unconfigured");
    assert_eq!(domains[0].state, "configured");

    // Delete unconfigured slot 2 -> refused pre-check (NoDkekDomain).
    match crate::device::dkek_delete_domain(reader.clone(), 2, Some(pin.clone())) {
        Ok(_) => panic!("deleting unconfigured slot 2 unexpectedly succeeded"),
        Err(e) => {
            println!("delete unconfigured slot 2 rejected: {} / {}", e.code, e.message);
            assert_eq!(e.code, "NoDkekDomain");
        }
    }

    // Re-create domain 1 in freed slot and import share B.
    let d1 = crate::device::dkek_setup_domain(reader.clone(), 1, 1, Some(pin.clone()))
        .expect("re-create domain 1 failed");
    assert_eq!((d1.total, d1.remaining), (1, 1));
    let s1 = crate::device::dkek_import_share(
        reader.clone(),
        1,
        hex::encode(share_b),
        Some(pin.clone()),
    )
    .expect("share import re-created domain 1 failed");
    assert_eq!((s1.total, s1.remaining), (1, 0));
    assert_eq!(s1.kcv_hex, kcv_b);
    println!("domain 1 re-created: total={} remaining={} kcv={}", s1.total, s1.remaining, s1.kcv_hex);

    println!("key-domain lifecycle automation: OK (no PINs or blobs printed)");
}

/// APPROVED X.509 + data-objects automation test:
/// reset (no DKEK), generate EC P-256 + RSA-1024 keys, generate self-signed
/// X.509 certificates (On-device TBS signing; PEM files written to temp for
/// OpenSSL verification), then import public (1000 bytes, multi-chunk) and
/// PIN-protected data objects, verify list/export/duplicate/auth/delete.
///
/// Side effects: wipes test data; leaves device initialized with synthetic
/// PINs, test keys ID 1/2, no data objects (deleted at end).
#[test]
#[ignore = "hardware: APPROVED X.509 self-signed + data-object roundtrip test (1 INITIALIZE + 2 keygens + 2 cert signs + imports/exports/deletes); set PICO_HSM_HW_TEST=1"]
fn hw_x509_and_data_objects_automation() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware test");
        return;
    }
    let reader = reader();
    let (pin, so_pin) = synthetic_test_pins();
    crate::device::init_device(reader.clone(), pin.clone(), so_pin, 3, None, false, None)
        .expect("INITIALIZE failed");
    println!("INITIALIZE (no DKEK): OK");

    // --- Self-signed X.509 certificates ---
    let ec_key = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("x509_ec".to_string()),
        Some(pin.clone()),
        None,
        None,
        None,
    )
    .expect("EC key generation failed");
    let ec_pem = crate::device::generate_self_signed_cert(
        reader.clone(),
        ec_key.id,
        ec_key.spki_hex.clone(),
        "ec-test".to_string(),
        "Test Org".to_string(),
        "Lab".to_string(),
        "DE".to_string(),
        30,
        true,
        Some(pin.clone()),
    )
    .expect("EC self-signed cert generation failed");
    let ec_der = crate::device::extract_der_cert(ec_pem.as_bytes()).expect("EC cert DER parses");
    match crate::device::parse_x509_pubkey(&ec_der) {
        Some(crate::device::X509Pubkey::Ec { curve, .. }) => {
            println!("EC cert generated: {} bytes PEM, curve={curve:?}", ec_pem.len());
            assert_eq!(curve.as_deref(), Some("secp256r1"));
        }
        other => panic!("EC cert public key unexpected: {other:?}"),
    }

    let rsa_key = crate::device::gen_rsa(
        reader.clone(),
        1024,
        Some("x509_rsa".to_string()),
        Some(pin.clone()),
        None,
        None,
        None,
    )
    .expect("RSA key generation failed");
    let rsa_pem = crate::device::generate_self_signed_cert(
        reader.clone(),
        rsa_key.id,
        rsa_key.spki_hex.clone(),
        "rsa-test".to_string(),
        "Test Org".to_string(),
        String::new(),
        String::new(),
        365,
        false,
        Some(pin.clone()),
    )
    .expect("RSA self-signed cert generation failed");
    let rsa_der = crate::device::extract_der_cert(rsa_pem.as_bytes()).expect("RSA cert DER parses");
    match crate::device::parse_x509_pubkey(&rsa_der) {
        Some(crate::device::X509Pubkey::Rsa { bits }) => {
            println!("RSA cert generated: {} bytes PEM, bits={bits}", rsa_pem.len());
            assert_eq!(bits, 1024);
        }
        other => panic!("RSA cert public key unexpected: {other:?}"),
    }

    // Write certs to temp for external OpenSSL verification.
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let cert_dir = std::env::temp_dir().join(format!("picohsm-hw-certs-{stamp}"));
    std::fs::create_dir_all(&cert_dir).expect("create temp cert dir");
    let ec_path = cert_dir.join("ec.pem");
    let rsa_path = cert_dir.join("rsa.pem");
    std::fs::write(&ec_path, &ec_pem).expect("write ec cert");
    std::fs::write(&rsa_path, &rsa_pem).expect("write rsa cert");
    println!("cert files for OpenSSL: {} | {}", ec_path.display(), rsa_path.display());

    // Local validation negatives (no device op).
    let err = crate::device::generate_self_signed_cert(
        reader.clone(),
        0,
        None,
        "x".to_string(),
        String::new(),
        String::new(),
        String::new(),
        30,
        false,
        Some(pin.clone()),
    )
    .expect_err("ID 0 must be refused");
    assert_eq!(err.code, "RefusedCert");
    let err = crate::device::generate_self_signed_cert(
        reader.clone(),
        ec_key.id,
        ec_key.spki_hex.clone(),
        "x".to_string(),
        String::new(),
        String::new(),
        String::new(),
        0,
        false,
        Some(pin.clone()),
    )
    .expect_err("validity 0 must be refused");
    assert_eq!(err.code, "BadValidity");

    // --- PKCS#15 data objects ---
    let pub_data: Vec<u8> = (0..1000u32).map(|i| (i % 251) as u8).collect();
    let sec_data: Vec<u8> = b"synthetic-protected-data-object-payload".to_vec();
    let pub_entry = crate::device::import_data_object(
        reader.clone(),
        "pub-test".to_string(),
        "pico-hsm-app".to_string(),
        false,
        pub_data.clone(),
        Some(pin.clone()),
    )
    .expect("public data object import failed");
    println!(
        "imported public data object: data_fid={} descriptor={} size={:?}",
        pub_entry.data_fid, pub_entry.descriptor_fid, pub_entry.size
    );
    assert!(pub_entry.data_fid.starts_with("CF"));
    assert!(pub_entry.descriptor_fid.starts_with("C9"));
    assert_eq!(pub_entry.size, Some(1000));

    let sec_entry = crate::device::import_data_object(
        reader.clone(),
        "sec-test".to_string(),
        "pico-hsm-app".to_string(),
        true,
        sec_data.clone(),
        Some(pin.clone()),
    )
    .expect("protected data object import failed");
    println!(
        "imported protected data object: data_fid={} descriptor={}",
        sec_entry.data_fid, sec_entry.descriptor_fid
    );
    assert!(sec_entry.data_fid.starts_with("CD"));
    assert!(sec_entry.descriptor_fid.starts_with("C9"));

    // Duplicate label refused before writing.
    let err = crate::device::import_data_object(
        reader.clone(),
        "pub-test".to_string(),
        "x".to_string(),
        false,
        vec![1, 2, 3],
        Some(pin.clone()),
    )
    .expect_err("duplicate label must be refused");
    assert_eq!(err.code, "DataObjectExists");

    let list = crate::device::list_data_objects(reader.clone()).expect("list data objects");
    println!(
        "data objects listed: {}",
        list.iter()
            .map(|e| format!("{}({},{:?})", e.label, e.data_fid, e.size))
            .collect::<Vec<_>>()
            .join(" ")
    );
    assert_eq!(list.len(), 2);
    let pub_listed = list.iter().find(|e| e.label == "pub-test").expect("public listed");
    assert_eq!(pub_listed.size, Some(1000));
    let sec_listed = list.iter().find(|e| e.label == "sec-test").expect("protected listed");
    assert_eq!(sec_listed.size, None);

    // Public export without PIN.
    let pub_export = crate::device::export_data_object(reader.clone(), pub_entry.descriptor_fid.clone(), None)
        .expect("public export without PIN failed");
    assert_eq!(pub_export.data_hex, hex::encode(&pub_data).to_uppercase());
    println!("public data export: OK ({} bytes)", pub_data.len());

    // Protected export without PIN -> auth_required DataAuth.
    let err = crate::device::export_data_object(reader.clone(), sec_entry.descriptor_fid.clone(), None)
        .expect_err("protected export without PIN must be refused");
    println!("protected export without PIN rejected: {} (auth_required={})", err.code, err.auth_required);
    assert_eq!(err.code, "DataAuth");
    assert!(err.auth_required);

    // Protected export with PIN.
    let sec_export = crate::device::export_data_object(
        reader.clone(),
        sec_entry.descriptor_fid.clone(),
        Some(pin.clone()),
    )
    .expect("protected export with PIN failed");
    assert_eq!(sec_export.data_hex, hex::encode(&sec_data).to_uppercase());
    println!("protected data export with PIN: OK ({} bytes)", sec_data.len());

    // Delete without PIN refused, then with PIN succeeds for both.
    let err = crate::device::delete_data_object(
        reader.clone(),
        sec_entry.descriptor_fid.clone(),
        sec_entry.data_fid.clone(),
        None,
    )
    .expect_err("delete without PIN must be refused");
    assert_eq!(err.code, "DataAuth");
    let msg = crate::device::delete_data_object(
        reader.clone(),
        sec_entry.descriptor_fid.clone(),
        sec_entry.data_fid.clone(),
        Some(pin.clone()),
    )
    .expect("protected data delete failed");
    println!("delete protected: {msg}");
    let msg = crate::device::delete_data_object(
        reader.clone(),
        pub_entry.descriptor_fid.clone(),
        pub_entry.data_fid.clone(),
        Some(pin.clone()),
    )
    .expect("public data delete failed");
    println!("delete public: {msg}");

    let list_after = crate::device::list_data_objects(reader.clone()).expect("list after delete");
    assert!(list_after.is_empty());
    println!("X.509 + data objects automation: OK (no PINs printed)");
}

fn opensc_exe(tool: &str) -> std::path::PathBuf {
    std::path::Path::new(r"C:\Program Files\OpenSC Project\OpenSC\tools").join(format!("{tool}.exe"))
}

fn run_opensc(tool: &str, args: &[String], redact: &[&str]) -> (bool, String) {
    let out = std::process::Command::new(opensc_exe(tool))
        .args(args)
        .output()
        .unwrap_or_else(|e| panic!("failed to launch {tool}: {e}"));
    let code = out
        .status
        .code()
        .map(|c| c.to_string())
        .unwrap_or_else(|| "terminated".to_string());
    let mut text = format!(
        "exit={}\nstdout: {}\nstderr: {}",
        code,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    for sec in redact {
        if !sec.is_empty() {
            text = text.replace(sec, "<redacted>");
        }
    }
    (out.status.success(), text)
}

/// APPROVED OpenSC interoperability test (OpenSC installed under
/// C:\Program Files\OpenSC Project\OpenSC):
/// 1. Wipe/INITIALIZE via app with DKEK slots=1 + synthetic PINs;
/// 2. OpenSC `sc-hsm-tool --create-dkek-share` creates a REAL OpenSC .pbe
///    share file; app `import_dkek_share_file` decrypts/imports it;
///    app generates an EC key and wraps it;
/// 3. OpenSC `pkcs11-tool` writes public + private data objects; app lists,
///    verifies sizes, exports public without PIN / protected without PIN
///    (refused) / protected with PIN (content match);
/// 4. App imports public + protected data objects; OpenSC `pkcs15-tool -C`
///    lists them; `pkcs11-tool --read-object` reads both and byte-compares;
/// 5. App deletes all four data objects; final list empty.
///
/// Synthetic PINs/password are runtime/constant test values, never printed.
#[test]
#[ignore = "hardware: APPROVED OpenSC interop test (1 INITIALIZE/DKEK share import, 1 keygen+wrap, OpenSC/app data object write/read/delete); set PICO_HSM_HW_TEST=1"]
fn hw_opensc_interop_automation() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware test");
        return;
    }
    let dll = r"C:\Program Files\OpenSC Project\OpenSC\pkcs11\opensc-pkcs11.dll";
    assert!(std::path::Path::new(dll).exists(), "OpenSC pkcs11 module missing: {dll}");
    let reader = reader();
    let (pin, so_pin) = synthetic_test_pins();
    let pbe_pass = "opensc-interop-pass";

    // 1. Initialize with single DKEK domain pending 1 share.
    crate::device::init_device(reader.clone(), pin.clone(), so_pin.clone(), 3, Some(1), false, None)
        .expect("INITIALIZE (DKEK slots=1) failed");
    println!("INITIALIZE (DKEK slots=1): OK");

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("picohsm-opensc-interop-{stamp}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let pbe = dir.join("opensc-dkek.pbe");

    // 2. OpenSC creates a real .pbe DKEK share; app imports it.
    let (ok, out) = run_opensc(
        "sc-hsm-tool",
        &[
            "--create-dkek-share".to_string(),
            pbe.to_string_lossy().to_string(),
            "--password".to_string(),
            pbe_pass.to_string(),
        ],
        &[&pin, &so_pin, pbe_pass],
    );
    if !ok {
        panic!("OpenSC create-dkek-share failed: {out}");
    }
    let pbe_bytes = std::fs::read(&pbe).expect("read OpenSC .pbe");
    assert_eq!(pbe_bytes.len(), 64, "OpenSC .pbe size");
    assert_eq!(&pbe_bytes[..8], b"Salted__");
    println!("OpenSC create-dkek-share: OK (64 bytes, Salted__ header)");
    let dkek_status = crate::device::import_dkek_share_file(
        reader.clone(),
        0,
        pbe_bytes,
        pbe_pass.to_string(),
        Some(pin.clone()),
    )
    .expect("app import of OpenSC .pbe failed");
    println!(
        "app imported OpenSC .pbe: total={} remaining={} kcv={}",
        dkek_status.total, dkek_status.remaining, dkek_status.kcv_hex
    );
    assert_eq!((dkek_status.total, dkek_status.remaining), (1, 0));

    // OpenSC status readback (no args) — print status lines only.
    let (ok, out) = run_opensc("sc-hsm-tool", &[], &[&pin, &so_pin, pbe_pass]);
    println!("OpenSC sc-hsm-tool status exit_ok={ok}:");
    for line in out.lines() {
        if line.contains("Version") || line.contains("DKEK") || line.contains("PIN") {
            println!("  {}", line.trim());
        }
    }

    // App keygen + wrap using the OpenSC-created DKEK.
    let key = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some("opensc_dkek_key".to_string()),
        Some(pin.clone()),
        None,
        None,
        None,
    )
    .expect("EC keygen failed");
    let blob = crate::device::wrap_key(reader.clone(), key.id, Some(pin.clone()))
        .expect("wrap with OpenSC-created DKEK failed");
    println!("app wrap with OpenSC-created DKEK: OK key id={} len={} bytes", key.id, blob.len() / 2);
    drop(blob);

    // 3. OpenSC creates public + private data objects via PKCS#11.
    let opensc_pub_data = b"hello-from-opensc-public-data".to_vec();
    let opensc_priv_data = b"hello-from-opensc-private-data".to_vec();
    let opensc_pub_file = dir.join("opensc-pub.bin");
    let opensc_priv_file = dir.join("opensc-priv.bin");
    std::fs::write(&opensc_pub_file, &opensc_pub_data).expect("write opensc pub file");
    std::fs::write(&opensc_priv_file, &opensc_priv_data).expect("write opensc priv file");

    let write_args = |file: &std::path::Path, label: &str, private: bool| -> Vec<String> {
        let mut args = vec![
            "--module".to_string(), dll.to_string(),
            "--login".to_string(),
            "--pin".to_string(), pin.clone(),
            "--write-object".to_string(), file.to_string_lossy().to_string(),
            "--type".to_string(), "data".to_string(),
            "--label".to_string(), label.to_string(),
            "--application-label".to_string(), "opensc-app".to_string(),
        ];
        if private {
            args.push("--private".to_string());
        }
        args
    };
    let (ok, out) = run_opensc("pkcs11-tool", &write_args(&opensc_pub_file, "opensc-pub", false), &[&pin]);
    if !ok { panic!("OpenSC write public data object failed: {out}"); }
    println!("OpenSC pkcs11-tool wrote public data object 'opensc-pub'");
    let (ok, out) = run_opensc("pkcs11-tool", &write_args(&opensc_priv_file, "opensc-priv", true), &[&pin]);
    if !ok { panic!("OpenSC write private data object failed: {out}"); }
    println!("OpenSC pkcs11-tool wrote private data object 'opensc-priv'");

    // App lists both OpenSC-created objects.
    let list = crate::device::list_data_objects(reader.clone()).expect("app list data objects");
    println!(
        "app list after OpenSC writes: {}",
        list.iter().map(|e| format!("{}({},{},size={:?})", e.label, e.data_fid, if e.protected { "PIN" } else { "pub" }, e.size)).collect::<Vec<_>>().join(" ")
    );
    let listed_pub = list.iter().find(|e| e.label == "opensc-pub").expect("opensc-pub missing in app list");
    let listed_priv = list.iter().find(|e| e.label == "opensc-priv").expect("opensc-priv missing in app list");
    assert!(!listed_pub.protected);
    assert_eq!(listed_pub.size, Some(opensc_pub_data.len()));
    assert!(listed_priv.protected);
    assert_eq!(listed_priv.size, None);

    let exp_pub = crate::device::export_data_object(reader.clone(), listed_pub.descriptor_fid.clone(), None)
        .expect("export OpenSC public data object failed");
    assert_eq!(exp_pub.data_hex, hex::encode(&opensc_pub_data).to_uppercase());
    let err = crate::device::export_data_object(reader.clone(), listed_priv.descriptor_fid.clone(), None)
        .expect_err("OpenSC private data object read without PIN must be refused");
    println!("OpenSC-created private object without PIN rejected: {} auth_required={}", err.code, err.auth_required);
    assert_eq!(err.code, "DataAuth");
    let exp_priv = crate::device::export_data_object(reader.clone(), listed_priv.descriptor_fid.clone(), Some(pin.clone()))
        .expect("export OpenSC private data object with PIN failed");
    assert_eq!(exp_priv.data_hex, hex::encode(&opensc_priv_data).to_uppercase());
    println!("app export of OpenSC objects: public + protected OK");

    // 4. App creates public + protected data objects; OpenSC must list/read them.
    let app_pub_data = b"hello-from-app-public-data".to_vec();
    let app_priv_data = b"hello-from-app-private-data".to_vec();
    let app_pub_entry = crate::device::import_data_object(
        reader.clone(), "app-pub".to_string(), "pico-hsm-app".to_string(), false, app_pub_data.clone(), Some(pin.clone()),
    ).expect("app import public data object failed");
    let app_priv_entry = crate::device::import_data_object(
        reader.clone(), "app-priv".to_string(), "pico-hsm-app".to_string(), true, app_priv_data.clone(), Some(pin.clone()),
    ).expect("app import protected data object failed");
    println!(
        "app imported data objects: app-pub={}/{} app-priv={}/{}",
        app_pub_entry.data_fid, app_pub_entry.descriptor_fid,
        app_priv_entry.data_fid, app_priv_entry.descriptor_fid
    );

    let (ok, out) = run_opensc("pkcs15-tool", &["--list-data-objects".to_string()], &[&pin]);
    println!("OpenSC pkcs15-tool --list-data-objects exit_ok={ok}:");
    for line in out.lines() {
        if line.contains("Data object") || line.contains("app-") || line.contains("opensc-") || line.contains("label") || line.contains("Path") {
            println!("  {}", line.trim());
        }
    }
    if !ok { panic!("pkcs15-tool list failed: {out}"); }
    assert!(out.contains("app-pub") && out.contains("app-priv"), "OpenSC did not list app-created data objects:\n{out}");

    let out_pub_file = dir.join("opensc-read-app-pub.bin");
    let read_args = |label: &str, out_file: &std::path::Path| -> Vec<String> {
        vec![
            "--module".to_string(), dll.to_string(),
            "--login".to_string(),
            "--pin".to_string(), pin.clone(),
            "--read-object".to_string(),
            "--type".to_string(), "data".to_string(),
            "--label".to_string(), label.to_string(),
            "--output-file".to_string(), out_file.to_string_lossy().to_string(),
        ]
    };
    let (ok, out) = run_opensc("pkcs11-tool", &read_args("app-pub", &out_pub_file), &[&pin]);
    if !ok { panic!("OpenSC read app-pub failed: {out}"); }
    assert_eq!(std::fs::read(&out_pub_file).expect("read app-pub out"), app_pub_data);
    let out_priv_file = dir.join("opensc-read-app-priv.bin");
    let (ok, out) = run_opensc("pkcs11-tool", &read_args("app-priv", &out_priv_file), &[&pin]);
    if !ok { panic!("OpenSC read app-priv failed: {out}"); }
    assert_eq!(std::fs::read(&out_priv_file).expect("read app-priv out"), app_priv_data);
    println!("OpenSC pkcs11-tool read of app-created public + protected data objects: byte-identical OK");

    // 5. App deletes all four data objects.
    let list2 = crate::device::list_data_objects(reader.clone()).expect("list before delete");
    assert_eq!(list2.len(), 4, "expected 4 data objects, got {}", list2.len());
    for e in list2 {
        let msg = crate::device::delete_data_object(reader.clone(), e.descriptor_fid.clone(), e.data_fid.clone(), Some(pin.clone()))
            .unwrap_or_else(|err| panic!("delete {} failed: {} / {}", e.label, err.code, err.message));
        println!("deleted {}: {}", e.label, msg);
    }
    let list3 = crate::device::list_data_objects(reader.clone()).expect("list after delete");
    assert!(list3.is_empty());
    println!("OpenSC interop automation: OK (no PINs or DKEK shares printed)");
}

/// APPROVED OpenSC wrapped-key `.bin` interop + label restore automation
/// (issue #9):
/// 1. INITIALIZE slots=1, import synthetic share 0x11x32;
/// 2. generate EC P-256 key (ID 1) with label + WRAP purpose; export via
///    app `wrap_key_opensc` (app.bin) and via OpenSC `sc-hsm-tool
///    --wrap-key` (opensc.bin); parse app.bin with app preview;
/// 3. wipe/re-INITIALIZE slots=1 with same share; OpenSC `sc-hsm-tool
///    --unwrap-key app.bin --key-reference 1` restores it; app verifies
///    label on C401;
/// 4. wipe/re-INITIALIZE slots=1 with same share; app parses opensc.bin,
///    unwraps blob as ID 1, applies embedded label via `set_label`;
///    app verifies label on C401.
///
/// Side effects: three INITIALIZE wipes, three share imports, one EC keygen,
/// two wraps (app + OpenSC), one OpenSC unwrap, one app unwrap, one label
/// write. Synthetic PINs/blobs are never printed; temp `.bin` files are only
/// in the OS temp dir. OpenSC CLI non-zero exit after its success output is
/// logged and followed by app-side verification (not masked).
#[test]
#[ignore = "hardware: APPROVED OpenSC .bin interop + label restore test (3 INITIALIZE + 3 share imports + 1 keygen + 1 app wrap + 1 OpenSC wrap + 1 OpenSC unwrap + 1 app unwrap + 1 label); set PICO_HSM_HW_TEST=1"]
fn hw_opensc_wrap_and_label_restore_automation() {
    if !hw_enabled() {
        eprintln!("PICO_HSM_HW_TEST=1 not set; skipping hardware test");
        return;
    }
    let reader = reader();
    let share = hex::encode([0x11u8; 32]);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("picohsm-opensc-wrap-{stamp}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let app_bin = dir.join("app-export.bin");
    let opensc_bin = dir.join("opensc-export.bin");
    let expected_label = "opensc-label-test";

    // Phase 1: initialize, complete DKEK, generate key, export both formats.
    let (pin1, so1) = synthetic_test_pins();
    crate::device::init_device(reader.clone(), pin1.clone(), so1, 3, Some(1), false, None)
        .expect("phase 1 INITIALIZE failed");
    crate::device::dkek_import_share(reader.clone(), 0, share.clone(), Some(pin1.clone()))
        .expect("phase 1 share import failed");
    let key = crate::device::gen_ec(
        reader.clone(),
        "secp256r1".to_string(),
        Some(expected_label.to_string()),
        Some(pin1.clone()),
        None,
        Some(vec![0x73, 0x92, 0x93]),
        None,
    )
    .expect("EC keygen failed");
    assert_eq!(key.id, 1);
    let exported = crate::device::wrap_key_opensc(reader.clone(), key.id, Some(pin1.clone()))
        .expect("wrap_key_opensc failed");
    println!(
        "app OpenSC .bin export: {} bytes, label={:?}, prkd={}, cert={}",
        exported.file_bytes.len(),
        exported.label,
        exported.prkd_included,
        exported.cert_included
    );
    assert!(exported.prkd_included);
    assert_eq!(exported.label.as_deref(), Some(expected_label));
    let info = crate::device::parse_opensc_wrapped_key(exported.file_bytes.clone())
        .expect("parse_opensc_wrapped_key failed");
    assert_eq!(info.label.as_deref(), Some(expected_label));
    assert!(!info.key_blob_hex.is_empty());
    let raw = crate::opensc_wrap::decode_opensc_wrapped(&exported.file_bytes).expect("DER decode");
    assert_eq!(info.key_blob_hex, hex::encode(&raw.key_blob).to_uppercase());
    std::fs::write(&app_bin, &exported.file_bytes).expect("write app-export.bin");

    let (ok, out) = run_opensc(
        "sc-hsm-tool",
        &[
            "--wrap-key".to_string(),
            opensc_bin.to_string_lossy().to_string(),
            "--key-reference".to_string(),
            "1".to_string(),
            "--pin".to_string(),
            pin1.clone(),
        ],
        &[&pin1],
    );
    let opensc_bytes = std::fs::read(&opensc_bin).unwrap_or_default();
    if !ok && opensc_bytes.is_empty() {
        panic!("OpenSC sc-hsm-tool --wrap-key failed: {out}");
    }
    if !ok {
        println!("OpenSC sc-hsm-tool --wrap-key returned non-zero exit despite producing output; continuing: {out}");
    } else {
        println!("OpenSC sc-hsm-tool --wrap-key: OK ({} bytes)", opensc_bytes.len());
    }
    assert!(!opensc_bytes.is_empty());

    // Phase 2: OpenSC unwraps the app-exported .bin after wipe.
    let (pin2, so2) = synthetic_test_pins();
    crate::device::init_device(reader.clone(), pin2.clone(), so2, 3, Some(1), false, None)
        .expect("phase 2 INITIALIZE failed");
    crate::device::dkek_import_share(reader.clone(), 0, share.clone(), Some(pin2.clone()))
        .expect("phase 2 share import failed");
    let (ok, out) = run_opensc(
        "sc-hsm-tool",
        &[
            "--unwrap-key".to_string(),
            app_bin.to_string_lossy().to_string(),
            "--key-reference".to_string(),
            "1".to_string(),
            "--pin".to_string(),
            pin2.clone(),
        ],
        &[&pin2],
    );
    if !ok && !out.contains("Key successfully imported") {
        panic!("OpenSC sc-hsm-tool --unwrap-key of app .bin failed: {out}");
    }
    if !ok {
        println!("OpenSC sc-hsm-tool --unwrap-key returned non-zero exit despite 'Key successfully imported'; verifying device state: {out}");
    } else {
        println!("OpenSC sc-hsm-tool --unwrap-key app-export.bin: OK");
    }
    let keys2 = crate::device::list_keys(reader.clone()).expect("list_keys phase 2");
    let c4_2 = keys2.iter().find(|e| e.fid == "C401").expect("C401 present after OpenSC unwrap");
    println!("phase 2 OpenSC unwrap C401 label={:?}", c4_2.label);
    assert_eq!(c4_2.label.as_deref(), Some(expected_label));

    // Phase 3: app imports the OpenSC-exported .bin and applies its label.
    let (pin3, so3) = synthetic_test_pins();
    crate::device::init_device(reader.clone(), pin3.clone(), so3, 3, Some(1), false, None)
        .expect("phase 3 INITIALIZE failed");
    crate::device::dkek_import_share(reader.clone(), 0, share, Some(pin3.clone()))
        .expect("phase 3 share import failed");
    let info_os = crate::device::parse_opensc_wrapped_key(opensc_bytes)
        .expect("parse OpenSC-exported .bin failed");
    println!(
        "parsed OpenSC .bin: label={:?}, cert={:?}, has_cert={}",
        info_os.label, info_os.cert_kind, info_os.has_cert
    );
    assert_eq!(info_os.label.as_deref(), Some(expected_label));
    crate::device::unwrap_key(reader.clone(), 1, info_os.key_blob_hex, Some(pin3.clone()))
        .expect("unwrap_key of OpenSC .bin failed");
    let label = info_os.label.clone().expect("label present");
    crate::device::set_label(reader.clone(), "C401".to_string(), label.clone(), Some(pin3.clone()))
        .expect("set_label after OpenSC restore failed");
    let keys3 = crate::device::list_keys(reader.clone()).expect("list_keys phase 3");
    let c4_3 = keys3.iter().find(|e| e.fid == "C401").expect("C401 present after app import");
    println!("phase 3 app import C401 label={:?}", c4_3.label);
    assert_eq!(c4_3.label.as_deref(), Some(label.as_str()));
    println!("OpenSC .bin interop + label restore automation: OK (no PINs or blobs printed)");
}
