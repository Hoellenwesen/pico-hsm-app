/**
 * Backup bundle helpers (pure, unit-tested). A bundle is an UNTRUSTED file
 * until validated — `isBundle` is the gate before any restore touch.
 */

export interface BundleKey {
  id: number;
  label: string | null;
  kind: string;
  detail: string;
  blobHex: string;
  /** Key domain recorded at generation (informational; restore auto-matches DKEK). */
  keyDomain?: number | null;
}

export interface BackupBundle {
  app: string;
  format: number;
  created: string;
  boardSerial: string | null;
  dkekKcv: string;
  /** UI-selected domain at backup time (informational only). Each key wraps
   * with its OWN domain DKEK; restore matches DKEKs automatically by content,
   * so this field is never used for routing. */
  domain: number;
  keys: BundleKey[];
}

export function isBundle(v: unknown): v is BackupBundle {
  if (typeof v !== "object" || v === null) return false;
  const b = v as BackupBundle;
  return (
    b.app === "pico-hsm-app" &&
    b.format === 1 &&
    typeof b.dkekKcv === "string" &&
    typeof b.domain === "number" &&
    Array.isArray(b.keys) &&
    b.keys.every(
      (k) =>
        typeof k === "object" &&
        k !== null &&
        typeof k.id === "number" &&
        Number.isInteger(k.id) &&
        k.id >= 1 &&
        k.id <= 255 &&
        typeof k.blobHex === "string" &&
        /^[0-9A-Fa-f]+$/.test(k.blobHex) &&
        k.blobHex.length % 2 === 0 &&
        k.blobHex.length > 0,
    )
  );
}

/** Normalize a pasted share: strip whitespace, uppercase. Null when malformed. */
export function normalizeShare(input: string): string | null {
  const hex = input.replace(/\s+/g, "").toUpperCase();
  return /^[0-9A-F]{64}$/.test(hex) ? hex : null;
}

/**
 * True when pasted text is the hex dump of an encrypted OpenSC `.pbe` share
 * file (64 bytes = 128 hex chars, starting with ASCII "Salted__").
 * Such files need the password and the .pbe import path, not raw-hex import.
 */
export function looksLikePbeHex(input: string): boolean {
  const hex = input.replace(/\s+/g, "").toLowerCase();
  return /^[0-9a-f]{128}$/.test(hex) && hex.startsWith("53616c7465645f5f");
}
