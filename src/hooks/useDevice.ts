import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { toast } from "sonner";
import { audit } from "../lib/auditLog";
import {
  tauriApi,
  type CardStatus,
  type DeviceError,
  type FirmwareVersion,
  type FlashInfo,
  type FlashProgress,
  type FlashResult,
  type PinStatus,
  type PlatformInfo,
  type RtcTime,
  type SecureInfo,
  type SerialInfo,
} from "../lib/tauri";

export interface FieldErrors {
  rtc: string | null;
  version: string | null;
  flash: string | null;
  secure: string | null;
  pin: string | null;
  sopin: string | null;
  serial: string | null;
  platform: string | null;
}

export type InitState = "unknown" | "uninitialized" | "initialized";

export interface LiveState {
  present: boolean;
  reader: string | null;
  atrHex: string | null;
  protocol: string | null;
  rtc: RtcTime | null;
  rtcDate: Date | null;
  version: FirmwareVersion | null;
  flash: FlashInfo | null;
  secure: SecureInfo | null;
  pin: PinStatus | null;
  sopin: PinStatus | null;
  serial: SerialInfo | null;
  platform: PlatformInfo | null;
  fieldErrors: FieldErrors;
  /** From the PIN probe: NotInitialized (6A88) -> uninitialized. */
  init: InitState;
  /** Human-readable reason why no live data is available (no board connected). */
  transportNote: string | null;
}

const EMPTY_ERRORS: FieldErrors = { rtc: null, version: null, flash: null, secure: null, pin: null, sopin: null, serial: null, platform: null };

const EMPTY_LIVE: LiveState = {
  present: false,
  reader: null,
  atrHex: null,
  protocol: null,
  rtc: null,
  rtcDate: null,
  version: null,
  flash: null,
  secure: null,
  pin: null,
  sopin: null,
  serial: null,
  platform: null,
  fieldErrors: EMPTY_ERRORS,
  init: "unknown",
  transportNote: "Probing for device…",
};

function errText(e: unknown): string {
  const err = e as DeviceError;
  if (err && typeof err.code === "string") return `${err.code}${"message" in err && err.message ? `: ${err.message}` : ""}`;
  return String(e);
}

function parseRtc(display: string): Date | null {
  // "YYYY-MM-DD HH:MM:SS"
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(display);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function useDevice() {
  const [bootsel, setBootsel] = useState(false);
  const [live, setLive] = useState<LiveState>(EMPTY_LIVE);
  // User-PIN, memory-only: never persisted, never logged, cleared on disconnect.
  // (Kept for upcoming authenticated commands; the rescue clock needs no auth.)
  const [sessionPin, setSessionPin] = useState<string | null>(null);
  const [pinRequired, setPinRequired] = useState(false);
  // NOTE: no second-ticker here on purpose — the whole tree re-rendered every
  // second just for the sidebar clock. The Sidebar owns a local Clock instead.
  const pollRef = useRef(0);

  // Live polling, two tiers for speed:
  // - fast (every 5 s): presence, ATR/protocol, RTC, PIN/SO-PIN retries.
  // - slow: version, flash, secure, serial, platform — once per reader
  //   connection plus on manual refresh / after mutations (probeNonce).
  // Static data re-read every cycle was the main perf drain (~20 APDUs).
  const [probeNonce, setProbeNonce] = useState(0);
  const slowDoneFor = useRef<{ key: string; nonce: number } | null>(null);
  // Auto clock-sync: at most 3 attempts per connection (device may be busy).
  const clockSync = useRef<{ key: string; tries: number } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const myPoll = ++pollRef.current;

    async function probe() {
      try {
        const readers = await tauriApi.listReaders();
        if (cancelled || myPoll !== pollRef.current) return;
        if (readers.length === 0) {
          setLive((l) => ({
            ...l,
            ...EMPTY_LIVE,
            transportNote: "No smartcard readers found. Connect the Pico HSM or start pcscd.",
          }));
          setSessionPin(null);
          setPinRequired(false);
          clockSync.current = null;
          slowDoneFor.current = null;
          return;
        }
        const reader = readers[0];
        let status: CardStatus;
        try {
          status = await tauriApi.cardStatus(reader);
        } catch (e) {
          if (cancelled || myPoll !== pollRef.current) return;
          const err = e as DeviceError;
          setLive((l) => ({
            ...l,
            ...EMPTY_LIVE,
            reader,
            transportNote: err.hint || err.message,
          }));
          setSessionPin(null);
          setPinRequired(false);
          clockSync.current = null;
          slowDoneFor.current = null;
          return;
        }
        // Best-effort enrichment: each may fail independently (busy, old fw, uninitialized).
        // Errors are kept per field so Details/Diagnose can show them (remote debugging).
        // Fast tier always; slow tier only for new connections or explicit refresh.
        const enrichKey = `${status.reader}|${status.atr_hex}`;
        const needSlow = slowDoneFor.current?.key !== enrichKey || slowDoneFor.current.nonce !== probeNonce;
        const fastSettled = await Promise.all([
          tauriApi.rtcTime(reader).then(
            (v) => ({ ok: true as const, v }),
            (e) => ({ ok: false as const, e }),
          ),
          tauriApi.pinRetries(reader).then(
            (v) => ({ ok: true as const, v }),
            (e) => ({ ok: false as const, e }),
          ),
          tauriApi.sopinRetries(reader).then(
            (v) => ({ ok: true as const, v }),
            (e) => ({ ok: false as const, e }),
          ),
        ]);
        if (cancelled || myPoll !== pollRef.current) return;
        const [rtcR, pinR, sopinR] = fastSettled;
        const rtc = rtcR.ok ? rtcR.v : null;
        type Settled<T> = { ok: true; v: T } | { ok: false; e: unknown };
        let versionR: Settled<FirmwareVersion> | null = null;
        let flashR: Settled<FlashInfo> | null = null;
        let secureR: Settled<SecureInfo> | null = null;
        let serialR: Settled<SerialInfo> | null = null;
        let platformR: Settled<PlatformInfo> | null = null;
        if (needSlow) {
          [versionR, flashR, secureR, serialR, platformR] = await Promise.all([
            tauriApi.version(reader).then(
              (v) => ({ ok: true as const, v }),
              (e) => ({ ok: false as const, e }),
            ),
            tauriApi.flash(reader).then(
              (v) => ({ ok: true as const, v }),
              (e) => ({ ok: false as const, e }),
            ),
            tauriApi.secure(reader).then(
              (v) => ({ ok: true as const, v }),
              (e) => ({ ok: false as const, e }),
            ),
            tauriApi.serial(reader).then(
              (v) => ({ ok: true as const, v }),
              (e) => ({ ok: false as const, e }),
            ),
            tauriApi.platform(reader).then(
              (v) => ({ ok: true as const, v }),
              (e) => ({ ok: false as const, e }),
            ),
          ]);
          if (cancelled || myPoll !== pollRef.current) return;
          slowDoneFor.current = { key: enrichKey, nonce: probeNonce };
        }
        setLive((prev) => {
          // Keep slow-tier values across fast cycles of the same connection.
          const sameConn = prev.present && prev.reader === status.reader;
          // Init probe: PIN query answering -> initialized; 6A88
          // (NotInitialized) -> uninitialized; other errors keep prior state.
          const pinCode = !pinR.ok ? (pinR.e as DeviceError)?.code : undefined;
          const init: InitState =
            pinCode === "NotInitialized" ? "uninitialized" : pinR.ok ? "initialized" : sameConn ? prev.init : "unknown";
          return {
            present: true,
            reader: status.reader,
            atrHex: status.atr_hex,
            protocol: status.protocol,
            rtc,
            rtcDate: rtc ? parseRtc(rtc.display) : null,
            version: versionR ? (versionR.ok ? versionR.v : null) : sameConn ? prev.version : null,
            flash: flashR ? (flashR.ok ? flashR.v : null) : sameConn ? prev.flash : null,
            secure: secureR ? (secureR.ok ? secureR.v : null) : sameConn ? prev.secure : null,
            pin: pinR.ok ? pinR.v : null,
            sopin: sopinR.ok ? sopinR.v : null,
            serial: serialR ? (serialR.ok ? serialR.v : null) : sameConn ? prev.serial : null,
            platform: platformR ? (platformR.ok ? platformR.v : null) : sameConn ? prev.platform : null,
            init,
            fieldErrors: {
              rtc: rtcR.ok ? null : errText(rtcR.e),
              version: versionR ? (versionR.ok ? null : errText(versionR.e)) : sameConn ? prev.fieldErrors.version : null,
              flash: flashR ? (flashR.ok ? null : errText(flashR.e)) : sameConn ? prev.fieldErrors.flash : null,
              secure: secureR ? (secureR.ok ? null : errText(secureR.e)) : sameConn ? prev.fieldErrors.secure : null,
              pin: pinR.ok ? null : errText(pinR.e),
              sopin: sopinR.ok ? null : errText(sopinR.e),
              serial: serialR ? (serialR.ok ? null : errText(serialR.e)) : sameConn ? prev.fieldErrors.serial : null,
              platform: platformR ? (platformR.ok ? null : errText(platformR.e)) : sameConn ? prev.fieldErrors.platform : null,
            },
            transportNote: null,
          };
        });
        // Auto clock-sync: the RTC is volatile (no battery) and resets on
        // power loss, so a fresh connection usually reports RtcNotSet (or a
        // stale pre-2024 epoch). Set host time automatically, max 3 tries
        // per connection — the manual Sync button remains for retries/drift.
        const clockMissing =
          (!rtcR.ok && (rtcR.e as DeviceError)?.code === "RtcNotSet") ||
          (rtc !== null && rtc.year < 2024);
        const connKey = `${status.reader}|${status.atr_hex}`;
        const syncState = clockSync.current;
        if (clockMissing && (syncState?.key !== connKey || syncState.tries < 3)) {
          clockSync.current = { key: connKey, tries: (syncState?.key === connKey ? syncState.tries : 0) + 1 };
          void (async () => {
            try {
              const now = new Date();
              await tauriApi.setRtc(status.reader, {
                year: now.getFullYear(),
                month: now.getMonth() + 1,
                day: now.getDate(),
                weekday: now.getDay(),
                hour: now.getHours(),
                minute: now.getMinutes(),
                second: now.getSeconds(),
              });
              // Silent on purpose: auto-sync runs on every connect.
              // The manual Sync button (Diagnose) still reports success/failure.
              setProbeNonce((n) => n + 1);
            } catch {
              // Attempts exhausted via the tries counter; Diagnose keeps the
              // error and the manual Sync button stays available.
            }
          })();
        }
      } catch (e) {
        if (cancelled || myPoll !== pollRef.current) return;
        const err = e as DeviceError;
        setLive((l) => ({
          ...l,
          ...EMPTY_LIVE,
          transportNote: err.hint || err.message || "PC/SC unavailable.",
        }));
        // Total PCSC failure: drop the session too (device may be gone;
        // a stale PIN would fail confusingly on return).
        setSessionPin(null);
        setPinRequired(false);
      }
    }

    void probe();
    const t = setInterval(probe, 5000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [probeNonce]);

  const online = live.present;
  // Version: rescue applet first, SELECT-FCP as fallback.
  // No device -> nulls across the board (UI shows N/A badges).
  const versionDisplay = live.platform?.version ?? live.version?.display ?? null;
  const serialDisplay = live.serial?.serial ?? live.platform?.board_hex ?? null;
  // Device options word from SELECT-FCP tag 0x85 (see sc_hsm.h HSM_OPT_*).
  const optsWord = live.version ? parseInt(live.version.opts_hex, 16) : null;
  const securityOpts =
    optsWord === null
      ? null
      : {
          pressConfirm: (optsWord & 0x0100) !== 0,
          keyCounter: (optsWord & 0x0200) !== 0,
          secureLock: (optsWord & 0x0400) !== 0,
          resetRetryCounter: (optsWord & 0x0001) !== 0,
          resetOnly: (optsWord & 0x0020) !== 0,
        };
  // Init state comes from the PIN probe (NotInitialized = 6A88), not from
  // heuristics. Offline -> unknown.
  const initState: InitState = live.present ? live.init : "unknown";

  // Memory from the rescue applet (FLASH INFO). Firmware size is only
  // reported on Pico targets (24-byte response) — otherwise N/A.

  // Reconnect detection: leaving BOOTSEL/normal reboot returns as a fresh
  // presence — drop the bootsel view back to normal with a toast.
  const prevOnline = useRef(online);
  useEffect(() => {
    if (online && !prevOnline.current && bootsel) {
      setBootsel(false);
      toast.success("Device back online", { description: "Reconnected in normal mode." });
    }
    prevOnline.current = online;
  }, [online, bootsel]);

  async function rebootDevice(toBootsel: boolean): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const msg = await tauriApi.reboot(live.reader, toBootsel);
      audit("device.reboot", toBootsel ? "BOOTSEL" : "normal", "ok");
      return msg;
    } catch (e) {
      audit("device.reboot", toBootsel ? "BOOTSEL" : "normal", "error", (e as DeviceError)?.code);
      throw e;
    }
  }

  async function syncClock(dt: import("../lib/tauri").HostDatetime): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    const msg = await tauriApi.setRtc(live.reader, dt);
    setProbeNonce((n) => n + 1);
    return msg;
  }

  /** Re-read everything immediately instead of waiting for the interval. */
  function refresh() {
    setProbeNonce((n) => n + 1);
  }

  /** Flash a UF2 image with live progress. Long-running (reboots + waits). */
  async function flashFirmware(path: string, onProgress: (p: FlashProgress) => void): Promise<FlashResult> {
    if (!live.reader) throw new Error("No device connected.");
    const unlisten = await listen<FlashProgress>("flash-progress", (e) => onProgress(e.payload));
    try {
      const res = await tauriApi.flashUf2(live.reader, path);
      audit("firmware.flash", `v${res.old_version} → v${res.new_version}`, "ok");
      setProbeNonce((n) => n + 1);
      return res;
    } catch (e) {
      audit("firmware.flash", "UF2 image", "error", (e as DeviceError)?.code);
      throw e;
    } finally {
      unlisten();
    }
  }

  /** Write dynamic options (press-confirm, key-counter) with session PIN. */
  async function saveDynops(pressConfirm: boolean, keyCounter: boolean): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const msg = await tauriApi.setDynops(live.reader, pressConfirm, keyCounter, sessionPin);
      audit("dynops.save", `press-confirm=${pressConfirm} key-counter=${keyCounter}`, "ok");
      setProbeNonce((n) => n + 1);
      return msg;
    } catch (e) {
      audit("dynops.save", `press-confirm=${pressConfirm} key-counter=${keyCounter}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Rename a description record (PRKD/CD/DCOD) with session PIN. */
  async function renameLabel(fid: string, label: string): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const msg = await tauriApi.setLabel(live.reader, fid, label, sessionPin);
      audit("label.rename", fid, "ok");
      return msg;
    } catch (e) {
      audit("label.rename", fid, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Delete a key group (CC + C4 + CE) with session PIN. */
  async function deleteKey(id: number): Promise<import("../lib/tauri").DeleteResult> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const res = await tauriApi.deleteKey(live.reader, id, sessionPin);
      audit("key.delete", `ID ${id}`, "ok");
      return res;
    } catch (e) {
      audit("key.delete", `ID ${id}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Delete a standalone CA certificate with session PIN. */
  async function deleteCert(fid: string): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const msg = await tauriApi.deleteCert(live.reader, fid, sessionPin);
      audit("cert.delete", fid, "ok");
      return msg;
    } catch (e) {
      audit("cert.delete", fid, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Export a certificate's public key as PEM with session PIN. */
  async function exportCert(fid: string): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      return await tauriApi.exportPubkey(live.reader, fid, sessionPin);
    } catch (e) {
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** List PKCS#15 data objects (no PIN). */
  async function listDataObjects(): Promise<import("../lib/tauri").DataObjectEntry[]> {
    if (!live.reader) throw new Error("No device connected.");
    return tauriApi.listDataObjects(live.reader);
  }

  /** Import a new PKCS#15 data object (requires session PIN on device). */
  async function importDataObject(
    label: string,
    application: string,
    isProtected: boolean,
    dataBytes: number[],
  ): Promise<import("../lib/tauri").DataObjectEntry> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const res = await tauriApi.importDataObject(
        live.reader,
        label,
        application,
        isProtected,
        dataBytes,
        sessionPin,
      );
      audit("data.import", `${isProtected ? "protected" : "public"}, ${dataBytes.length} bytes`, "ok");
      return res;
    } catch (e) {
      audit("data.import", `${isProtected ? "protected" : "public"}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Export/read a data object (protected objects require session PIN). */
  async function exportDataObject(descriptorFid: string): Promise<import("../lib/tauri").DataObjectExport> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const res = await tauriApi.exportDataObject(live.reader, descriptorFid, sessionPin);
      audit("data.export", descriptorFid, "ok");
      return res;
    } catch (e) {
      audit("data.export", descriptorFid, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Delete a data object (descriptor + data file). */
  async function deleteDataObject(descriptorFid: string, dataFid: string): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const msg = await tauriApi.deleteDataObject(live.reader, descriptorFid, dataFid, sessionPin);
      audit("data.delete", descriptorFid, "ok");
      return msg;
    } catch (e) {
      audit("data.delete", descriptorFid, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Generate a self-signed X.509 certificate for a key id (device signs the TBS). */
  async function generateSelfSignedCert(
    id: number,
    spkiHex: string | null,
    subject: { cn: string; o: string; ou: string; c: string },
    validityDays: number,
    codeSigning: boolean,
  ): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const pem = await tauriApi.generateSelfSignedCert(
        live.reader,
        id,
        spkiHex,
        subject,
        validityDays,
        codeSigning,
        sessionPin,
      );
      audit("cert.generate-self-signed", `ID ${id}, ${validityDays} day(s)${codeSigning ? ", codeSigning" : ""}`, "ok");
      return pem;
    } catch (e) {
      audit("cert.generate-self-signed", `ID ${id}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Export a PKCS#10 CSR for a key id with session PIN. Signs on-device. */
  async function exportCsr(
    id: number,
    spkiHex: string | null,
    subject: { cn: string; o: string; ou: string; c: string },
  ): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const pem = await tauriApi.exportCsr(live.reader, id, spkiHex, subject, sessionPin);
      audit("csr.export", `ID ${id}`, "ok");
      return pem;
    } catch (e) {
      audit("csr.export", `ID ${id}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Import an X.509 certificate file onto a key id with session PIN. */
  async function importCert(id: number, fileBytes: number[]): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const msg = await tauriApi.importCert(live.reader, id, fileBytes, sessionPin);
      audit("cert.import", `ID ${id} (${fileBytes.length} bytes)`, "ok");
      setProbeNonce((n) => n + 1);
      return msg;
    } catch (e) {
      audit("cert.import", `ID ${id}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Download a stored X.509 certificate as PEM with session PIN. */
  async function downloadCert(fid: string): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      return await tauriApi.downloadCert(live.reader, fid, sessionPin);
    } catch (e) {
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Generate a key with session PIN. Long RSA sizes block for minutes. */
  async function generateKey(
    kind: "aes" | "rsa" | "ec",
    param: number | string,
    label: string | null,
    opts?: { counter?: number | null; algorithms?: number[] | null; keyDomain?: number | null },
  ): Promise<import("../lib/tauri").GenResult> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const counter = opts?.counter ?? null;
      const algos = opts?.algorithms ?? null;
      const keyDomain = opts?.keyDomain ?? null;
      const res =
        kind === "aes"
          ? await tauriApi.genAes(live.reader, param as number, label, sessionPin, keyDomain)
          : kind === "rsa"
            ? await tauriApi.genRsa(live.reader, param as number, label, sessionPin, counter, algos, keyDomain)
            : await tauriApi.genEc(live.reader, param as string, label, sessionPin, counter, algos, keyDomain);
      audit("key.generate", `ID ${res.id} (${kind})`, "ok");
      return res;
    } catch (e) {
      audit("key.generate", `(${kind})`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }
  /** Read a DKEK key-domain status; with an unlocked session the KCV is real. */
  async function dkekStatus(domain: number): Promise<import("../lib/tauri").DkekStatus> {
    if (!live.reader) throw new Error("No device connected.");
    return tauriApi.dkekStatus(live.reader, domain, sessionPin);
  }

  /** Read all key-domain slots with real KCVs when the session is unlocked. */
  async function listKeyDomainsAuth(): Promise<import("../lib/tauri").KeyDomainInfo[]> {
    if (!live.reader) throw new Error("No device connected.");
    return tauriApi.listKeyDomainsAuth(live.reader, sessionPin);
  }

  /** Import one DKEK share with session PIN (finalize needs login). */
  async function dkekImportShare(domain: number, shareHex: string): Promise<import("../lib/tauri").DkekStatus> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const res = await tauriApi.dkekImportShare(live.reader, domain, shareHex, sessionPin);
      audit("dkek.import-share", `domain ${domain} (${res.total - res.remaining}/${res.total})`, "ok");
      setProbeNonce((n) => n + 1);
      return res;
    } catch (e) {
      audit("dkek.import-share", `domain ${domain}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Import one DKEK share from an OpenSC .pbe share file (decrypted in the backend; never logged). */
  async function importDkekShareFile(
    domain: number,
    fileBytes: number[],
    password: string,
  ): Promise<import("../lib/tauri").DkekStatus> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const res = await tauriApi.importDkekShareFile(live.reader, domain, fileBytes, password, sessionPin);
      audit("dkek.import-share", `domain ${domain} (OpenSC .pbe, ${res.total - res.remaining}/${res.total})`, "ok");
      setProbeNonce((n) => n + 1);
      return res;
    } catch (e) {
      audit("dkek.import-share", `domain ${domain} (OpenSC .pbe)`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Create a DKEK domain with N shares (auth required). */
  async function dkekSetupDomain(domain: number, shares: number): Promise<import("../lib/tauri").DkekStatus> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const res = await tauriApi.dkekSetupDomain(live.reader, domain, shares, sessionPin);
      audit("dkek.setup", `domain ${domain}, ${shares} shares`, "ok");
      setProbeNonce((n) => n + 1);
      return res;
    } catch (e) {
      audit("dkek.setup", `domain ${domain}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Clear imported DKEK shares of a configured domain (auth required); keeps configured count. */
  async function clearDkekDomain(domain: number): Promise<import("../lib/tauri").DkekStatus> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const res = await tauriApi.dkekClearDomain(live.reader, domain, sessionPin);
      audit("dkek.clear-shares", `domain ${domain} (${res.total - res.remaining}/${res.total})`, "ok");
      setProbeNonce((n) => n + 1);
      return res;
    } catch (e) {
      audit("dkek.clear-shares", `domain ${domain}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Delete a key-domain slot (firmware refuses if keys still reference it; auth required). */
  async function deleteDkekDomain(domain: number): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const msg = await tauriApi.dkekDeleteDomain(live.reader, domain, sessionPin);
      audit("dkek.delete", `domain ${domain}`, "ok");
      setProbeNonce((n) => n + 1);
      return msg;
    } catch (e) {
      audit("dkek.delete", `domain ${domain}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Wrap a key with its DKEK domain (auth required). Returns blob hex. */
  async function wrapKey(id: number): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const blob = await tauriApi.wrapKey(live.reader, id, sessionPin);
      audit("key.wrap", `ID ${id} (${blob.length / 2} bytes)`, "ok");
      return blob;
    } catch (e) {
      audit("key.wrap", `ID ${id}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Wrap one key as an OpenSC-compatible `.bin` file (auth required). */
  async function wrapKeyOpensc(id: number): Promise<import("../lib/tauri").OpenscExportResult> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const res = await tauriApi.wrapKeyOpensc(live.reader, id, sessionPin);
      audit("key.wrap-opensc", `ID ${id} (${res.file_bytes.length} bytes)`, "ok");
      return res;
    } catch (e) {
      audit("key.wrap-opensc", `ID ${id}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Unwrap a blob as a key id (auth required). */
  async function unwrapKey(id: number, blobHex: string): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const msg = await tauriApi.unwrapKey(live.reader, id, blobHex, sessionPin);
      audit("key.restore", `ID ${id}`, "ok");
      setProbeNonce((n) => n + 1);
      return msg;
    } catch (e) {
      audit("key.restore", `ID ${id}`, "error", (e as DeviceError)?.code);
      if ((e as DeviceError)?.auth_required) requestPin();
      throw e;
    }
  }

  /** Verify the User-PIN. Stored in RAM only, cleared on disconnect. Never logged. */
  async function login(pin: string): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    const msg = await tauriApi.login(live.reader, pin);
    setSessionPin(pin);
    setPinRequired(false);
    setProbeNonce((n) => n + 1);
    return msg;
  }

  function logout() {
    setSessionPin(null);
    setPinRequired(false);
  }

  /** Initialize (or wipe + re-initialize) the device. Destructive.
   * The device is authenticated afterwards, so the new User-PIN becomes
   * the session PIN directly — no extra VERIFY roundtrip. */
  async function initializeDevice(
    userPin: string,
    soPin: string,
    retries: number,
    dkekSlots: number | null,
    dkekRandom: boolean,
    keyDomains: number | null = null,
  ): Promise<string> {
    if (!live.reader) throw new Error("No device connected.");
    try {
      const msg = await tauriApi.initDevice(live.reader, userPin, soPin, retries, dkekSlots, dkekRandom, keyDomains);
      audit("device.init", "device initialized (keys erased)", "ok");
      setSessionPin(userPin);
      setPinRequired(false);
      setProbeNonce((n) => n + 1);
      return msg;
    } catch (e) {
      audit("device.init", "device initialization", "error", (e as DeviceError)?.code);
      throw e;
    }
  }

  /** "Later" on the PIN dialog: just close it. */
  function dismissPin() {
    setPinRequired(false);
  }

  /** Manual unlock trigger: opens the dialog. */
  function requestPin() {
    setPinRequired(true);
  }

  const device = {
    product: live.platform?.product ?? null,
    platform: live.platform?.platform ?? null,
    version: versionDisplay,
    serial: serialDisplay,
    connection: !live.present ? null : bootsel ? "RESCUE" : "NORMAL",
  };
  const memory = live.flash
    ? {
        freeBytes: live.flash.free_bytes,
        usedBytes: live.flash.used_bytes,
        totalBytes: live.flash.total_bytes,
        fileCount: live.flash.file_count,
        filesystemBytes: live.flash.flash_bytes,
        firmwareBytes: live.flash.firmware_bytes ?? null,
      }
    : null;

  return {
    online,
    bootsel,
    setBootsel,
    rebootDevice,
    syncClock,
    refresh,
    flashFirmware,
    saveDynops,
    renameLabel,
    deleteKey,
    deleteCert,
    exportCert,
    generateSelfSignedCert,
    listDataObjects,
    importDataObject,
    exportDataObject,
    deleteDataObject,
    exportCsr,
    importCert,
    downloadCert,
    generateKey,
    login,
    logout,
    initializeDevice,
    dkekStatus,
    listKeyDomainsAuth,
    dkekImportShare,
    importDkekShareFile,
    dkekSetupDomain,
    clearDkekDomain,
    deleteDkekDomain,
    wrapKey,
    wrapKeyOpensc,
    unwrapKey,
    unlocked: sessionPin !== null,
    pinRequired,
    requestPin,
    dismissPin,
    securityOpts,
    initState,
    live,
    transportNote: live.transportNote,
    device,
    memory,
  };
}

export type DeviceState = ReturnType<typeof useDevice>;
