import { describe, expect, it } from "vitest";
import { buildDiagnosticsReport, type DiagnosticsDeviceInput } from "./diagnostics";
import type { AuditEntry } from "./auditLog";

function device(): DiagnosticsDeviceInput {
  return {
    online: true,
    reader: "Test Reader 0",
    atr_hex: "3BFE00",
    protocol: "T=1",
    product: "HSM",
    platform: "RP2350",
    version: "6.6",
    serial: "TEST0001",
    connection: "NORMAL",
    firmware_opts_hex: "0001",
    flash_raw_hex: "0000001000000020",
    init_state: "initialized",
    pin_retries: { retries: 3, blocked: false },
    sopin_retries: { retries: 15, blocked: false },
    field_errors: { rtc: null, version: null, flash: null, secure: null, pin: null, sopin: null, serial: null, platform: null },
    transport_note: null,
  };
}

describe("buildDiagnosticsReport", () => {
  it("builds a versioned whitelist report", () => {
    const report = buildDiagnosticsReport({
      app: { version: "0.1.0", os: "windows", arch: "x86_64", family: "windows" },
      device: device(),
      audit: [{ ts: "2026-12-31T00:00:00.000Z", action: "key.generate", detail: "ID 1 (ec)", result: "ok" }],
      generatedAt: "2026-12-31T00:00:00.000Z",
    });
    expect(report.format).toBe(1);
    expect(report.generated_at).toBe("2026-12-31T00:00:00.000Z");
    expect(report.app?.version).toBe("0.1.0");
    expect(report.device.reader).toBe("Test Reader 0");
    expect(report.device.pin_retries).toEqual({ retries: 3, blocked: false });
    expect(report.audit).toHaveLength(1);
    expect(report.audit[0].action).toBe("key.generate");
  });

  it("never copies unexpected secret-looking fields from audit objects", () => {
    const dirty = {
      ts: "2026-12-31T00:00:00.000Z",
      action: "login",
      detail: "PIN correct.",
      result: "ok",
      pin: "12345678",
      password: "synthetic-password",
      apdu: "00200081083132333435363738",
    } as unknown as AuditEntry;
    const report = buildDiagnosticsReport({ app: null, device: device(), audit: [dirty] });
    const text = JSON.stringify(report);
    expect(text).not.toContain("12345678");
    expect(text).not.toContain("synthetic-password");
    expect(text).not.toContain("00200081");
    expect(Object.keys(report.audit[0]).sort()).toEqual(["action", "detail", "result", "ts"]);
  });

  it("only copies known device fields", () => {
    const dirty = { ...device(), sessionPin: "654321" } as unknown as DiagnosticsDeviceInput;
    const report = buildDiagnosticsReport({ app: null, device: dirty, audit: [] });
    expect(JSON.stringify(report)).not.toContain("654321");
    expect("sessionPin" in report.device).toBe(false);
  });
});
