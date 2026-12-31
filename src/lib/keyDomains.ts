import type { KeyDomainInfo } from "./tauri";

export type KeyDomainStatus = "loading" | "unconfigured" | "no_dkek" | "pending" | "complete";

type DomainLike = Pick<KeyDomainInfo, "state" | "total" | "remaining">;

/** Classify a key-domain slot for UI dropdowns / warnings. Pure helper. */
export function keyDomainStatus(d: DomainLike | null | undefined): KeyDomainStatus {
  if (!d || d.state === "loading") return "loading";
  if (d.state === "unconfigured") return "unconfigured";
  if (d.state !== "configured") return "loading";
  if (d.total === 0) return "no_dkek";
  if (d.remaining > 0) return "pending";
  return "complete";
}

/** True when keys in this domain cannot be wrapped yet (no complete DKEK). */
export function keyDomainIncomplete(d: DomainLike | null | undefined): boolean {
  const s = keyDomainStatus(d);
  return s === "unconfigured" || s === "no_dkek" || s === "pending";
}
