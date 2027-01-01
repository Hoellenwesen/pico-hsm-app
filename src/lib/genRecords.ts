/**
 * Generation records: what THIS app requested at key generation
 * (kind, size/curve, label, counter limit, purposes). Stored in
 * localStorage keyed by device serial + key id. Display data only —
 * never secrets. Keys created elsewhere (OpenSC, other machines)
 * have no record; the dialog falls back to device-derived values.
 */

export interface GenRecord {
  kind: "aes" | "rsa" | "ec";
  /** Bits (AES/RSA) or curve name (EC). */
  detail: string;
  label: string | null;
  /** Initial usage limit (null = unlimited). NOT a live counter value. */
  counter: number | null;
  /** Algorithm bytes requested (null = default/unrestricted). */
  algorithms: number[] | null;
  /** Purpose category chosen in the dialog (null = default/AES). */
  purpose: string | null;
  /** Key domain (0-15) selected at generation; absent in older records = 0. */
  keyDomain?: number | null;
  /** SPKI DER hex captured at generation (RSA/EC only). Public key — safe to store. */
  spkiHex?: string | null;
  createdAt: string;
}

const PREFIX = "picohsm.genrecord.";

function key(serial: string, id: number): string {
  return `${PREFIX}${serial}.${id}`;
}

export function saveGenRecord(
  serial: string,
  id: number,
  record: Omit<GenRecord, "createdAt">,
): void {
  try {
    localStorage.setItem(key(serial, id), JSON.stringify({ ...record, createdAt: new Date().toISOString() }));
  } catch {
    // Storage full/blocked — records are a convenience, not critical.
  }
}

/** Update fields of an existing record (e.g. label after rename). No-op when absent. */
export function patchGenRecord(serial: string | null, id: number, patch: Partial<GenRecord>): void {
  if (!serial) return;
  const current = loadGenRecord(serial, id);
  if (!current) return;
  try {
    localStorage.setItem(key(serial, id), JSON.stringify({ ...current, ...patch }));
  } catch {
    // ignore
  }
}

export function loadGenRecord(serial: string | null, id: number): GenRecord | null {
  if (!serial) return null;
  try {
    const raw = localStorage.getItem(key(serial, id));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as GenRecord;
    if (typeof parsed.kind !== "string" || typeof parsed.detail !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function deleteGenRecord(serial: string | null, id: number): void {
  if (!serial) return;
  try {
    localStorage.removeItem(key(serial, id));
  } catch {
    // ignore
  }
}

/** Remove records for this device serial whose key IDs no longer exist. */
export function pruneGenRecords(serial: string | null, existingIds: Iterable<number>): void {
  if (!serial) return;
  const keep = new Set(existingIds);
  const prefix = `${PREFIX}${serial}.`;
  try {
    const stale: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(prefix)) continue;
      const id = Number(k.slice(prefix.length));
      if (!Number.isInteger(id) || !keep.has(id)) stale.push(k);
    }
    for (const k of stale) localStorage.removeItem(k);
  } catch {
    // ignore
  }
}

/**
 * Reconcile stored record labels with the authoritative device PRKD labels.
 * Handles keys renamed externally (OpenSC) and restored keys whose old local
 * record had a different label.
 */
export function syncGenRecordLabels(serial: string | null, labels: Map<number, string | null>): void {
  if (!serial || labels.size === 0) return;
  const prefix = `${PREFIX}${serial}.`;
  try {
    const updates: [number, string | null][] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(prefix)) continue;
      const id = Number(k.slice(prefix.length));
      if (!labels.has(id)) continue;
      updates.push([id, labels.get(id) ?? null]);
    }
    for (const [id, label] of updates) {
      const current = loadGenRecord(serial, id);
      if (current && current.label !== label) {
        patchGenRecord(serial, id, { label });
      }
    }
  } catch {
    // ignore
  }
}

/** Remove every stored generation record for one device serial (e.g. after INITIALIZE wipe). */
export function clearGenRecords(serial: string | null): void {
  if (!serial) return;
  const prefix = `${PREFIX}${serial}.`;
  try {
    const stale: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix)) stale.push(k);
    }
    for (const k of stale) localStorage.removeItem(k);
  } catch {
    // ignore
  }
}
