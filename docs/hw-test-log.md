# Hardware test log — connected Pico HSM development device

Rules: hardware tests run only after explicit user approval and are executed
via `#[ignore]` tests in `src-tauri/src/hw_tests.rs` with
`PICO_HSM_HW_TEST=1`. Never record PINs, DKEK shares, wrapped blobs or real
share-file passwords here. Synthetic fixtures only.

## 2026-12-30 — issue #7 (OpenSC `.pbe` DKEK share import)

User approved testing against the connected development device and then
explicitly approved one DKEK share-import attempt to complete domain 0
(expected no-op rejection).

Device observed (read-only):

- Reader: `Pol Henarejos HID Interface 0`, protocol T=1
- ATR: `3BFE1800008131FE458031815448534D31738021408107FA`
- Platform: RP2350, product HSM, firmware 6.6, options word `0001`
- Board id: `D34A9A2026B660C3`
- DKEK domain 0: `total=3 remaining=0 kcv=0000000000000000 xkek=false`
  (KCV reads all-zero while unauthenticated; no PIN was entered)
- DKEK domains 1–15: `NoDkekDomain (SW=6A86)` — not configured

Tests run:

1. `hw_tests::hw_probe_readonly` (read-only device/DKEK probe) — passed.
2. `hw_tests::hw_import_opensc_pbe_on_complete_domain_is_rejected_noop`
   (single approved DKEK operation) — passed.
   - Input: synthetic OpenSC `.pbe` fixture (not a real share), no PIN.
   - Action: `import_dkek_share_file` decrypted the fixture in the backend
     and sent one share-import attempt to complete domain 0.
   - Result: rejected with `DkekComplete` (`SW=6986`, domain already
     complete); no successful import was possible by design.
   - Post-check: domain 0 still `total=3 remaining=0 kcv=0000000000000000
     xkek=false` — unchanged.
   - No reset, initialization, key generation, PIN attempt, flash write or
     firmware update was performed.

Not covered by this hardware run:

- Successful share import/rejection on an **incomplete** domain (would
  change DKEK state; requires a separate explicit approval, a disposable
  device state and a recovery plan).
- Manual GUI click-through; covered instead by frontend unit tests,
  TypeScript check and production build.

## 2026-12-30 — issue #7 successful OpenSC `.pbe` share import

User explicitly approved one INITIALIZE/wipe with DKEK share count 2 and two
DKEK share-import operations against the connected test device. User stated
the device contains test data only. The reset wiped all existing device
keys/certificates/PINs/DKEK.

Test: `hw_tests::hw_issue7_reset_init_and_import_two_opensc_pbe_shares`
(passed, 18.96 s).

Observed sequence:

- Before reset: RP2350 HSM, firmware 6.6; domain 0 `total=3 remaining=0
  kcv=0000000000000000 xkek=false`.
- `INITIALIZE` with synthetic runtime-generated test User-PIN/SO-PIN (never
  printed, persisted or recorded here), retry limit 3, DKEK slots = 2:
  `Device initialized. All previous keys are erased.`
- Domain 0 after init: `total=2 remaining=2 kcv=0000000000000000
  xkek=false` — as expected.
- Generated two synthetic OpenSC `.pbe` fixtures (64 bytes each; synthetic
  NPK/format, password is a synthetic test password, shares `0x11`×32 and
  `0x22`×32 — not real credentials).
- Negative checks (no device write because decryption fails first):
  wrong password → `BadSharePassword`; invalid file → `BadShareFile`;
  domain status still `total=2 remaining=2`.
- Import synthetic share #1 via `import_dkek_share_file` with session PIN:
  result `total=2 remaining=1 kcv=866F4BDF72CBF689`; read-back confirmed
  `remaining=1`.
- Import synthetic share #2 (final) via `import_dkek_share_file`:
  result `total=2 remaining=0 kcv=DEB0E38CED1E41DE`.
- Independent KCV check: `SHA-256(0x11×32 XOR 0x22×32)[0..8]` uppercase =
  `DEB0E38CED1E41DE` — matches device KCV exactly.
- Read-back after completion: `total=2 remaining=0 xkek=false` (KCV reads
  zero when queried unauthenticated; final import response carried the
  expected KCV).

Final device state: initialized, no keys/certificates created, DKEK domain
0 complete with 2 test shares (synthetic DKEK = `0x33`×32, KCV
`DEB0E38CED1E41DE`), test User-PIN/SO-PIN generated at runtime and not
recorded. A future reset is possible without the old PIN (INITIALIZE does
not require authentication on this firmware/option state) and needs new
explicit approval.

Not performed: firmware update, key generation, wrap/unwrap, signing,
PIN change/unblock, or tests on any other domain.

## 2026-12-30 — issue #8 wrap/domain reproduction matrix

User explicitly approved one INITIALIZE/wipe (DKEK slots=1), one synthetic
share import, three key generations and three wrap attempts.

Test: `hw_tests::hw_issue8_wrap_domain_matrix` (passed, 221.72 s; RSA-2048
key generation dominated the runtime).

Observed sequence:

- Device before reset: RP2350 HSM, firmware 6.6; domain 0 `total=2 remaining=0`
  (previous synthetic test state, PIN not recorded).
- `INITIALIZE` with DKEK slots=1, retry limit 3, runtime-generated synthetic
  test User-PIN/SO-PIN (not printed/persisted) → `Device initialized. All
  previous keys are erased.`
- Domain 0 after init: `total=1 remaining=1`; after importing synthetic share
  `0x11`×32: `total=1 remaining=0 kcv=02D449A31FBB267C` — KCV matched the
  independently computed `SHA-256(0x11×32)[0..8]`.
- Generated EC P-256 key ID 1, custom purposes `[0x73,0x80,0x92,0x93]`,
  usage counter 1 → wrap **OK**, 335 wrapped bytes.
- Generated EC P-256 key ID 2, default/unrestricted purposes, unlimited
  counter → wrap **OK**, 331 wrapped bytes.
- Generated RSA-2048 key ID 3, custom purposes
  `[0x33,0x43,0x22,0x23,0x92,0x93]`, usage counter 1 (exact reporter scenario)
  → wrap **OK**, 593 wrapped bytes.
- Domain 0 final: `total=1 remaining=0`.

Result: issue #8 (wrap failing with `SW=6A88` despite complete domain 0)
**did not reproduce** on this test device/firmware 6.6 with a fresh
completion-1/1 state. Wrapped blobs and PINs were not printed or stored.

Final device state: DKEK domain 0 complete 1/1 (synthetic share `0x11`×32,
KCV `02D449A31FBB267C`), test keys ID 1–3 present, runtime test PINs not
recorded. Future reset possible without old PIN and requires new approval.

Not tested here: key-generation-before-DKEK-completion ordering, OpenSC
`sc-hsm-tool` wrap on the reporter's device/key, other firmware builds.

## 2026-12-30 — multi-domain initialization and key-domain selection

User explicitly approved one hardware test run for the new multi-domain
feature: INITIALIZE with 2 key-domain slots, two domain setups/share imports,
three key generations (including AES metadata) and two EC wrap attempts.

Test: `hw_tests::hw_key_domains_multi_domain_and_key_selection` (passed,
14.04 s).

Observed sequence:

- `INITIALIZE` with key-domain slots = 2 (INITIALIZE tag `0x97`), retry
  limit 3, runtime synthetic test PINs (not printed/persisted): OK.
- `list_key_domains` after init: `0=unconfigured 1=unconfigured`, slots
  2–15 `absent` (SW=6A86) — as expected.
- Domain 0 setup (1 share): `total=1 remaining=1`; imported synthetic share
  `0x11`×32 → `total=1 remaining=0 kcv=02D449A31FBB267C` (matches expected
  `SHA-256(0x11×32)[0..8]`).
- Domain 1 setup (1 share): `total=1 remaining=1`; imported synthetic share
  `0x22`×32 → `total=1 remaining=0 kcv=9F72EA0CF49536E3` (matches expected
  `SHA-256(0x22×32)[0..8]`, distinct from domain 0).
- `list_key_domains` after setup: domains 0/1 `configured`, domain 2
  `absent`.
- Keygen into unreserved slot 2 refused locally: `BadDomain / Key-domain
  slot 2 was not reserved at initialization` (no key created).
- EC P-256 key ID 1 in **domain 0** (tag 0x92=0) → wrap OK (331 bytes).
- EC P-256 key ID 2 in **domain 1** (tag 0x92=1) → wrap OK (331 bytes).
- AES-128 key ID 3 in **domain 1** (metadata APDU `00 48 … 03 92 01 01 00`)
  → generation OK (AES wrap not attempted: firmware requires a button
  press).

Final device state: two complete synthetic DKEK domains (0: KCV
`02D449A31FBB267C`; 1: KCV `9F72EA0CF49536E3`), test keys ID 1–3, runtime
test PINs not recorded. Future reset possible without old PIN and requires
new approval.

Not covered: unwrap/restore across the two domains (needs another device or
reset/second state), domain deletion refusal, OpenSC interop, manual GUI
check, and actual AES wrap (button press).

## 2026-12-31 — automated cross-domain restore/swap test

User explicitly approved running the cross-domain restore/swap test once
(two INITIALIZE wipes, four domain setups, four share imports, two EC key
generations, six wrap/unwrap operations).

Test: `hw_tests::hw_key_domains_restore_swap_automation` — **functional flow
passed; final test assertion failed due to an unauthenticated KCV read (test
bug, not a device failure)**.

Observed functional results:

- Phase A: INITIALIZE slots=2 OK; domain 0 with `0x11`×32 → complete KCV
  `02D449A31FBB267C`; domain 1 with `0x22`×32 → complete KCV
  `9F72EA0CF49536E3`; EC P-256 key in domain 0 wrapped (331 bytes), EC P-256
  key in domain 1 wrapped (331 bytes).
- Phase B: second INITIALIZE slots=2 OK; shares swapped between domains
  (domain 0 = `0x22`×32 → KCV `9F72EA0CF49536E3`; domain 1 = `0x11`×32 →
  KCV `02D449A31FBB267C`).
- Unwrap blob A → key ID 1 restored; unwrap blob B → key ID 2 restored.
- Re-wrap restored ID 1 (matching domain 1) → OK 331 bytes; re-wrap restored
  ID 2 (matching domain 0) → OK 331 bytes. This proves firmware auto-matched
  each DKEK to the swapped domain and stored the matching key-domain metadata.
- Final `list_key_domains` (unauthenticated) showed both domains `configured`
  with KCV `0000000000000000` — expected when unauthenticated (KCV requires
  login); the test assertion wrongly expected nonzero KCV here and panicked.
  Import responses during phase B already verified both KCVs.

Device state: wiped/reinitialized with swapped synthetic domains (domain 0 =
`0x22`×32, domain 1 = `0x11`×32), restored test keys ID 1 and 2, runtime
test PINs not recorded. Functional steps completed before the assertion
failure; no retry was attempted. Test assertion fixed (checks slot
state/counts only); rerun requires new explicit approval.

Rerun with user approval (2026-12-31):
`hw_tests::hw_key_domains_restore_swap_automation` **passed** (19.81 s) —
same flow, final slot readback `0=configured total=1 remaining=0
1=configured total=1 remaining=0`, cross-domain restore/swap verified.
Device ends in the same reset/swapped test state (domains 0/1 complete,
restored test keys ID 1/2, runtime test PINs not recorded).

## 2026-12-31 — key-domain clear / delete / recreate lifecycle

User explicitly approved running the key-domain lifecycle automation once.

Test: `hw_tests::hw_key_domains_lifecycle_automation` — **passed** (10.07 s).

Observed sequence:

- INITIALIZE with key-domain slots = 3, synthetic test PINs: OK.
- Domain 0 (`0x11`×32) → complete KCV `02D449A31FBB267C`; domain 1
  (`0x22`×32) → complete KCV `9F72EA0CF49536E3`; domain 2 left unconfigured.
- EC P-256 key ID 1 generated in domain 0 → initial wrap OK (331 bytes).
- `dkek_clear_domain(0)` (`00 52 04 00`, authenticated): `total=1
  remaining=1 kcv=0000000000000000`; wrap of key ID 1 then rejected with
  `NoDkekDomain` / `SW=6A88` — expected.
- Re-imported synthetic share `0x11`×32 into domain 0: complete again, KCV
  `02D449A31FBB267C`; wrap of key ID 1 OK again (331 bytes).
- Attempted `dkek_delete_domain(0)` while key ID 1 references it: refused
  `DomainInUse` / `SW=6A89`; domain 0 remained complete.
- `dkek_delete_domain(1)` (empty): OK — firmware's post-delete `SW=6A88`
  handled as success, slot verified `unconfigured` via `list_key_domains`.
- Attempted `dkek_delete_domain(2)` on unconfigured slot: refused pre-check
  `NoDkekDomain` / `SW=6A88` (no delete APDU sent).
- Re-created domain 1 in freed slot and imported `0x22`×32: complete KCV
  `9F72EA0CF49536E3` — slot reusable.

Final device state: slots 0 and 1 complete with the two synthetic DKEKs, slot
2 unconfigured; test key ID 1 (EC P-256) in domain 0; runtime test PINs not
recorded. No retries needed.

## 2026-12-31 — self-signed X.509 + PKCS#15 data objects

User explicitly approved running the combined X.509 + data-object automation
once. First attempt stopped early (INITIALIZE no-DKEK + EC P-256 key ID 1
created, then `generate_self_signed_cert` refused because `key_details`
misclassified the fresh EC P-256 key without CE certificate as AES — PKCS#15
size sets overlap: 256 bits = AES-256/EC P-256). Fixed `key_details` to use
the PKCS#15 usage word as tie-breaker (EC sign/derive bits vs AES
encrypt/decrypt). No cert/data-object operations had run before stopping.

Rerun with new user approval:
`hw_tests::hw_x509_and_data_objects_automation` — **passed** (90.03 s).

Observed results:

- INITIALIZE (DKEK none), runtime synthetic PINs: OK.
- EC P-256 key ID 1 → self-signed cert (PEM 652 bytes, secp256r1, validity 30
  days, codeSigning EKU enabled) generated by on-device TBS signing.
- RSA-1024 key ID 2 → self-signed cert (PEM 733 bytes, 1024 bit, validity 365
  days, no EKU) generated by on-device TBS signing.
- Local negatives: ID 0 → `RefusedCert`; validity 0 → `BadValidity`.
- OpenSSL 4.1 verification of the two saved PEM files (temp dir
  `picohsm-hw-certs-1798673835`):
  - EC: subject/issuer `CN=ec-test, O=Test Org, OU=Lab, C=DE`; ECDSA-SHA256;
    P-256; BasicConstraints critical CA:FALSE; KeyUsage critical Digital
    Signature; EKU Code Signing; `openssl verify -CAfile ec.pem ec.pem` → OK.
  - RSA: subject/issuer `CN=rsa-test, O=Test Org`; sha256WithRSAEncryption;
    1024 bit; BasicConstraints critical CA:FALSE; KeyUsage critical Digital
    Signature, Key Encipherment; `openssl verify -CAfile rsa.pem rsa.pem` → OK.
- Data objects (no PIN required for list/public export):
  - Import public `pub-test` (1000 bytes, multi-chunk) → `CF01` / `C901`,
    size 1000; import PIN-protected `sec-test` (39 bytes) → `CD01` / `C902`.
  - `list_data_objects`: `pub-test(CF01, size 1000)`, `sec-test(CD01, size
    unknown without login)`.
  - Public export without PIN → OK (1000 bytes, byte-identical).
  - Protected export without PIN → refused `DataAuth` (SW=6982, auth_required).
  - Protected export with PIN → OK (39 bytes, byte-identical).
  - Duplicate label import `pub-test` → refused `DataObjectExists` before write.
  - Delete protected without PIN → refused `DataAuth`.
  - Delete protected/public with PIN → deleted both FID + descriptor; final
    list empty.

Final device state: initialized without DKEK, test keys ID 1 (EC P-256) and
ID 2 (RSA-1024) present, no data objects, runtime synthetic PINs not recorded.
Certificate PEM files remain only in the temp directory (not stored on device).
Not covered: manual GUI click-through of the new Data objects tab / X.509
dialog, OpenSC cross-tool interop, threshold-password `.pbe` shares, and real
AES wrap button-press flow.

## 2026-12-31 — OpenSC interoperability (real `.pbe`, key wrap, data objects)

OpenSC is installed at `C:\Program Files\OpenSC Project\OpenSC` (version 6.6
status readback; tools `sc-hsm-tool`, `pkcs15-tool`, `pkcs11-tool`, module
`pkcs11\opensc-pkcs11.dll`).

User explicitly approved `hw_tests::hw_opensc_interop_automation` once.
First attempt stopped partway (no unexpected device error; app/OpenSC DCOD
mismatch):

- INITIALIZE DKEK slots=1, runtime synthetic PINs: OK.
- OpenSC `sc-hsm-tool --create-dkek-share` created a real 64-byte `.pbe`
  (`Salted__` header); app `import_dkek_share_file` imported it: `total=1
  remaining=0 kcv=D04D2615E9865C32`.
- `sc-hsm-tool` status: Version 6.6, User PIN reset with SO-PIN enabled,
  SO-PIN tries 15, User PIN tries 3, DKEK shares 1, KCV `0000000000000000`
  (expected unauthenticated zero KCV).
- App generated EC P-256 key ID 1 and wrapped it with the OpenSC-created
  DKEK: OK (331 bytes; blob discarded).
- OpenSC `pkcs11-tool` wrote public `opensc-pub` (`CF00`, 29 bytes) and
  `--private` `opensc-priv` (`CD01`). App list showed `opensc-priv` as
  PIN-protected size unknown, `opensc-pub` public size 29; app exported
  public without PIN OK, protected without PIN refused `DataAuth`
  (`auth_required=true`), protected with PIN OK.
- App imported `app-pub` (`CF01`/`C902`) and `app-priv` (`CD02`/`C903`).
- OpenSC `pkcs15-tool --list-data-objects` listed all four objects with
  paths `...::cf00`, `...::cf01`, `...::cd01`, `...::cd02`.
- OpenSC `pkcs11-tool --read-object --type data` read `app-pub`
  byte-identically, then failed on `app-priv` ("object not found"): our DCOD
  descriptor encoded `commonObjectFlags` with an extra leading `0x00`
  (`03 03 00 06 C0` instead of `03 02 06 C0`). OpenSC decoded flags `0x602`
  (no `SC_PKCS15_CO_FLAG_PRIVATE`), so its PKCS#11 module skipped the object
  (authId=1 on a non-private object is not added to the user PIN slot).
  Test aborted before cleanup; device left with the four synthetic data
  objects, DKEK 1/1, key ID 1.

Fix: `build_dcod` now emits OpenSC-compatible DER BIT STRING flags
`03 02 06 40` (modifiable, flags 0x2) for public and `03 02 06 C0`
(modifiable + private, flags 0x3) for protected, with authId=01; regression
assertions added to `data_object_descriptor_roundtrip` (Rust tests pass).

Rerun with new user approval:
`hw_tests::hw_opensc_interop_automation` — **passed** (28.90 s), temp dir
`picohsm-opensc-interop-1798674363`:

- INITIALIZE DKEK slots=1: OK.
- New OpenSC `.pbe` (64 bytes, `Salted__`); app import: `total=1 remaining=0
  kcv=B839EEFC6AD10583`.
- App EC P-256 keygen + wrap with OpenSC DKEK: OK (331 bytes, discarded).
- OpenSC `pkcs11-tool` wrote public + private data objects; app listed and
  exported public/private as above (without-PIN protected export refused).
- App imported `app-pub` (`CF01`/`C902`) and `app-priv` (`CD02`/`C903`).
- OpenSC `pkcs15-tool --list-data-objects`: all four listed; `pkcs11-tool`
  read `app-pub` and `app-priv` byte-identically (both 26 bytes).
- App deleted all four objects: `app-priv` (`CD02`, `C903`), `app-pub`
  (`CF01`, `C902`), `opensc-priv` (`CD01`, `C901`), `opensc-pub` (`CF00`,
  `C900`); final list empty.

Final device state: initialized with DKEK slots=1 complete (synthetic
OpenSC-created `.pbe` share password known only to the test, runtime
synthetic PINs not recorded), EC P-256 test key ID 1, no data objects.
Synthetic `.pbe` file and read/copy files remain only in the temp dirs
(`picohsm-opensc-interop-1798674153`, `picohsm-opensc-interop-1798674363`).
Not covered: threshold-password `.pbe` shares (multi-share), manual GUI
click-through of the new controls, and real AES wrap button-press flow.

## 2027-01-01 — issue #9 OpenSC wrapped-key `.bin` interop + labels (first attempt)

User explicitly approved running `hw_tests::hw_opensc_wrap_and_label_restore_automation`
once (3 INITIALIZE wipes, 3 synthetic share imports, 1 EC keygen, app
OpenSC `.bin` export, OpenSC `sc-hsm-tool --wrap-key`, OpenSC `--unwrap-key`,
app `.bin` import/unwrap/label).

Attempt stopped in phase 2 because the test harness treated OpenSC's
non-zero process exit status as failure:

- Phase 1: INITIALIZE slots=1 + share `0x11`×32 import OK; EC P-256 key ID 1
  with label `opensc-label-test` and WRAP purpose generated. App
  `wrap_key_opensc` produced 874 bytes with PRKD + certificate and label
  `opensc-label-test`; app preview parsed the same blob. OpenSC
  `sc-hsm-tool --wrap-key` also succeeded (874 bytes; temp files in
  `picohsm-opensc-wrap-1798835522`).
- Phase 2: INITIALIZE wipe + same share import OK; OpenSC
  `sc-hsm-tool --unwrap-key app-export.bin --key-reference 1 --pin …`
  printed:
  - `Wrapped key contains: Key blob / Private Key Description (PRKD) / Certificate`
  - `Key successfully imported`
  but the process exit status was non-zero (exact code not captured by the
  first harness version), so the test panicked before the app-side C401
  check. No recovery or retry was attempted.

Device state at stop: initialized with DKEK slots=1 complete (synthetic share
`0x11`×32 imported via app), key ID 1 restored by OpenSC according to its
output but not yet verified via app; runtime synthetic PINs not recorded.

Test harness updated afterwards: `run_opensc` now records the exit code, and
the OpenSC unwrap/wrap steps log a non-zero exit with success output and
continue to app-side verification instead of masking or prematurely failing.
Rerun requires new explicit approval.

Rerun with new user approval (2027-01-01):
`hw_tests::hw_opensc_wrap_and_label_restore_automation` — **passed** (20.14 s).

Observed results:

- Phase 1: INITIALIZE slots=1 + synthetic share `0x11`×32 imported; EC P-256
  key ID 1 generated (label `opensc-label-test`, WRAP purpose). App
  `wrap_key_opensc` produced 874 bytes with PRKD + certificate and label
  `opensc-label-test`; app preview parsed it; OpenSC `sc-hsm-tool --wrap-key`
  succeeded (874 bytes).
- Phase 2: INITIALIZE wipe + same share import; OpenSC
  `--unwrap-key app-export.bin --key-reference 1` printed `Key successfully
  imported` (and listed Key blob / PRKD / Certificate) but the OpenSC CLI
  returned **exit=1** after its success output. App-side verification:
  `list_keys` shows `C401` with label `opensc-label-test` — app export is
  readable by OpenSC and the label survives.
- Phase 3: INITIALIZE wipe + same share import; app parsed OpenSC's `.bin`
  (label `opensc-label-test`, certificate `cvc`, has_cert=true), unwrapped
  the key blob as ID 1 and applied the embedded label; `list_keys` verified
  `C401` label `opensc-label-test` — OpenSC wrap is readable/restorable by
  the app.

Final device state: initialized with DKEK slots=1 complete (synthetic share
`0x11`×32), EC P-256 test key ID 1 labeled `opensc-label-test`, no other
test keys or data objects; runtime synthetic PINs not recorded. Synthetic
`.bin` files remain in temp dir `picohsm-opensc-wrap-1798835607`.
Not covered: manual GUI click-through of the new .bin/label controls, JSON
restore label UI flow (backend `set_label` + genRecord logic covered by unit
tests and this label write), and X.509 certificate embedded in an OpenSC
`.bin` (OpenSC-generated .bin here carried a CVC certificate).
