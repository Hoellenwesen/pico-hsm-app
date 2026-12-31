import type { AuditEntry } from "./auditLog";
import type { AppInfo } from "./tauri";

export interface DiagnosticsPinStatus {
  retries: number;
  blocked: boolean;
}

export interface DiagnosticsDeviceInput {
  online: boolean;
  reader: string | null;
  atr_hex: string | null;
  protocol: string | null;
  product: string | null;
  platform: string | null;
  version: string | null;
  serial: string | null;
  connection: string | null;
  firmware_opts_hex: string | null;
  flash_raw_hex: string | null;
  init_state: string;
  pin_retries: DiagnosticsPinStatus | null;
  sopin_retries: DiagnosticsPinStatus | null;
  field_errors: Record<string, string | null>;
  transport_note: string | null;
}

export interface DiagnosticsAuditEntry {
  ts: string;
  action: string;
  detail: string;
  result: "ok" | "error";
  code?: string;
}

export interface DiagnosticsReport {
  format: 1;
  generated_at: string;
  app: AppInfo | null;
  device: DiagnosticsDeviceInput;
  audit: DiagnosticsAuditEntry[];
  notes: string[];
}

const FIELD_ERROR_KEYS = ["rtc", "version", "flash", "secure", "pin", "sopin", "serial", "platform"] as const;
const PIN_KEYS = ["retries", "blocked"] as const;

function pinStatus(p: DiagnosticsPinStatus | null): DiagnosticsPinStatus | null {
  if (!p) return null;
  return { retries: p[PIN_KEYS[0]], blocked: p[PIN_KEYS[1]] };
}

function fieldErrors(src: Record<string, string | null>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const key of FIELD_ERROR_KEYS) out[key] = src[key] ?? null;
  return out;
}

/**
 * Build a shareable diagnostics report from an explicit allow-list of fields.
 * Never include PINs, passwords, DKEK shares, wrapped blobs, raw APDU
 * payloads/responses, certificate/key bytes or arbitrary object fields.
 */
export function buildDiagnosticsReport(input: {
  app: AppInfo | null;
  device: DiagnosticsDeviceInput;
  audit: AuditEntry[];
  generatedAt?: string;
}): DiagnosticsReport {
  const d = input.device;
  return {
    format: 1,
    generated_at: input.generatedAt ?? new Date().toISOString(),
    app: input.app
      ? { version: input.app.version, os: input.app.os, arch: input.app.arch, family: input.app.family }
      : null,
    device: {
      online: d.online,
      reader: d.reader,
      atr_hex: d.atr_hex,
      protocol: d.protocol,
      product: d.product,
      platform: d.platform,
      version: d.version,
      serial: d.serial,
      connection: d.connection,
      firmware_opts_hex: d.firmware_opts_hex,
      flash_raw_hex: d.flash_raw_hex,
      init_state: d.init_state,
      pin_retries: pinStatus(d.pin_retries),
      sopin_retries: pinStatus(d.sopin_retries),
      field_errors: fieldErrors(d.field_errors),
      transport_note: d.transport_note,
    },
    // Explicit whitelist: strips any unexpected extra fields from stored entries.
    audit: input.audit.map((e) => ({
      ts: e.ts,
      action: e.action,
      detail: e.detail,
      result: e.result,
      ...(e.code ? { code: e.code } : {}),
    })),
    notes: [
      "Audit journal is app-side and excludes secrets by design; raw APDU payloads/responses are intentionally not included.",
      "Review reader/serial fields before posting publicly.",
    ],
  };
}
