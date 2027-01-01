import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearGenRecords,
  deleteGenRecord,
  loadGenRecord,
  patchGenRecord,
  pruneGenRecords,
  saveGenRecord,
  syncGenRecordLabels,
} from "./genRecords";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const base = {
  kind: "ec" as const,
  detail: "secp256r1",
  label: "old-label",
  counter: null,
  algorithms: null,
  purpose: null,
  keyDomain: 0,
};

describe("generation records", () => {
  it("saves, patches and deletes per serial + id", () => {
    saveGenRecord("SER1", 1, base);
    expect(loadGenRecord("SER1", 1)?.label).toBe("old-label");
    expect(loadGenRecord("SER2", 1)).toBeNull();
    patchGenRecord("SER1", 1, { label: "new-label" });
    expect(loadGenRecord("SER1", 1)?.label).toBe("new-label");
    deleteGenRecord("SER1", 1);
    expect(loadGenRecord("SER1", 1)).toBeNull();
  });

  it("prunes records whose key ids are gone, without touching other serials", () => {
    saveGenRecord("SER1", 1, base);
    saveGenRecord("SER1", 2, { ...base, label: "stale" });
    saveGenRecord("SER1", 3, { ...base, label: "kept" });
    saveGenRecord("SER2", 2, { ...base, label: "other-board" });
    pruneGenRecords("SER1", [3]);
    expect(loadGenRecord("SER1", 1)).toBeNull();
    expect(loadGenRecord("SER1", 2)).toBeNull();
    expect(loadGenRecord("SER1", 3)?.label).toBe("kept");
    expect(loadGenRecord("SER2", 2)?.label).toBe("other-board");
  });

  it("reconciles stored labels with device labels (including externally renamed)", () => {
    saveGenRecord("SER1", 1, { ...base, label: "stale-name" });
    saveGenRecord("SER1", 2, { ...base, label: "stale-two" });
    saveGenRecord("SER2", 1, { ...base, label: "other-board" });
    syncGenRecordLabels(
      "SER1",
      new Map([
        [1, "device-name"],
        [2, null],
      ]),
    );
    expect(loadGenRecord("SER1", 1)?.label).toBe("device-name");
    expect(loadGenRecord("SER1", 2)?.label).toBeNull();
    expect(loadGenRecord("SER2", 1)?.label).toBe("other-board");
  });

  it("clears only the wiped serial's records", () => {
    saveGenRecord("SER1", 1, base);
    saveGenRecord("SER1", 2, { ...base, label: "two" });
    saveGenRecord("SER2", 1, { ...base, label: "other" });
    clearGenRecords("SER1");
    expect(loadGenRecord("SER1", 1)).toBeNull();
    expect(loadGenRecord("SER1", 2)).toBeNull();
    expect(loadGenRecord("SER2", 1)?.label).toBe("other");
  });
});
