import { describe, expect, it } from "vitest";
import { keyDomainIncomplete, keyDomainStatus } from "./keyDomains";

describe("keyDomainStatus", () => {
  it("classifies configured, unconfigured, pending and complete domains", () => {
    expect(keyDomainStatus(null)).toBe("loading");
    expect(keyDomainStatus({ state: "loading", total: 0, remaining: 0 })).toBe("loading");
    expect(keyDomainStatus({ state: "absent", total: 0, remaining: 0 })).toBe("loading");
    expect(keyDomainStatus({ state: "unconfigured", total: 0, remaining: 0 })).toBe("unconfigured");
    expect(keyDomainStatus({ state: "configured", total: 0, remaining: 0 })).toBe("no_dkek");
    expect(keyDomainStatus({ state: "configured", total: 2, remaining: 1 })).toBe("pending");
    expect(keyDomainStatus({ state: "configured", total: 2, remaining: 0 })).toBe("complete");
  });

  it("flags only incomplete domains for warnings", () => {
    expect(keyDomainIncomplete({ state: "configured", total: 2, remaining: 0 })).toBe(false);
    expect(keyDomainIncomplete({ state: "configured", total: 2, remaining: 1 })).toBe(true);
    expect(keyDomainIncomplete({ state: "configured", total: 0, remaining: 0 })).toBe(true);
    expect(keyDomainIncomplete({ state: "unconfigured", total: 0, remaining: 0 })).toBe(true);
    expect(keyDomainIncomplete(null)).toBe(false);
  });
});
