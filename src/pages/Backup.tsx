import { useCallback, useEffect, useRef, useState } from "react";
import { Archive, Copy, Dices, Download, KeyRound, RefreshCw, Upload } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/Card";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { InfoRow } from "../components/InfoRow";
import { NA } from "../components/ui/NA";
import { tauriApi, type DeviceError, type DkekStatus, type KeyDomainInfo, type KeyEntry, type OpenscWrappedInfo } from "../lib/tauri";
import { isBundle, looksLikePbeHex, normalizeShare, type BackupBundle, type BundleKey } from "../lib/backup";
import { deleteGenRecord, loadGenRecord, saveGenRecord } from "../lib/genRecords";
import { useLang } from "../lib/i18n/LangContext";
import type { DeviceState } from "../hooks/useDevice";

function hexShare(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

function keyIdHex(id: number): string {
  return id.toString(16).toUpperCase().padStart(2, "0");
}

function labelFid(id: number): string {
  return `C4${keyIdHex(id)}`;
}

function firstFreeId(occupied: Set<number>): number {
  for (let id = 1; id <= 255; id++) {
    if (!occupied.has(id)) return id;
  }
  return 1;
}

export function Backup({ device }: { device: DeviceState }) {
  const { t, terr } = useLang();
  const [domain, setDomain] = useState(0);
  const [status, setStatus] = useState<DkekStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notConfigured, setNotConfigured] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [domainBusy, setDomainBusy] = useState(false);
  const [genCount, setGenCount] = useState(3);
  const [freshShares, setFreshShares] = useState<string[] | null>(null);
  const [paste, setPaste] = useState("");
  const [importing, setImporting] = useState(false);
  const [pbeBytes, setPbeBytes] = useState<number[] | null>(null);
  const [pbePassword, setPbePassword] = useState("");
  const [pbeBusy, setPbeBusy] = useState(false);
  const pbeInputRef = useRef<HTMLInputElement | null>(null);
  const [setupCount, setSetupCount] = useState(3);
  const [settingUp, setSettingUp] = useState(false);
  const reader = device.live.reader;
  const unlocked = device.unlocked;
  // Stable method ref: `device` is a fresh object every render — depending on
  // it would reload in a loop (flickering refresh + APDU spam).
  const deviceRef = useRef(device);
  deviceRef.current = device;

  const load = useCallback(async () => {
    if (!reader) {
      setStatus(null);
      setError(null);
      setNotConfigured(false);
      return;
    }
    setBusy(true);
    try {
      setStatus(await deviceRef.current.dkekStatus(domain));
      setError(null);
      setNotConfigured(false);
    } catch (e) {
      const text = terr(e as DeviceError);
      setStatus(null);
      setNotConfigured((e as DeviceError)?.code === "NoDkekDomain");
      setError(text.hint ? `${text.message}. ${text.hint}` : text.message);
    } finally {
      setBusy(false);
    }
  }, [reader, domain, terr, unlocked]);

  useEffect(() => {
    void load();
  }, [load]);

  function generate() {
    const n = Math.min(8, Math.max(1, genCount));
    setFreshShares(Array.from({ length: n }, hexShare));
  }

  async function copyShare(s: string, i: number) {
    try {
      await navigator.clipboard.writeText(s);
      toast.success(t("bk.copied"), { description: t("bk.copiedHint", { n: i + 1 }) });
    } catch {
      toast.error(t("bk.copyFailed"), { description: t("bk.copyFailedHint") });
    }
  }

  async function runSetup() {
    const n = Math.min(8, Math.max(1, setupCount));
    setSettingUp(true);
    try {
      const res = await device.dkekSetupDomain(domain, n);
      setStatus(res);
      setError(null);
      setNotConfigured(false);
      toast.success(t("bk.domainCreated"), { description: t("bk.domainCreatedHint", { domain, n }) });
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
      } else {
        const text = terr(err);
        toast.error(t("bk.setupFailed"), { description: text.hint ? `${text.message}. ${text.hint}` : text.message });
      }
    } finally {
      setSettingUp(false);
    }
  }

  async function runImport() {
    const hex = normalizeShare(paste);
    if (!hex) {
      if (looksLikePbeHex(paste)) {
        toast.error(t("bk.pbePastedTitle"), { description: t("bk.pbePastedHint") });
      } else {
        toast.error(t("bk.invalidShare"), { description: t("bk.invalidShareHint") });
      }
      return;
    }
    setImporting(true);
    try {
      const res = await device.dkekImportShare(domain, hex);
      setStatus(res);
      setPaste("");
      if (res.remaining === 0) {
        toast.success(t("bk.dkekComplete"), { description: t("bk.dkekCompleteHint", { kcv: res.kcv_hex }) });
      } else {
        toast.success(t("bk.shareImported"), { description: t("bk.shareImportedHint", { remaining: res.remaining, total: res.total }) });
      }
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
      } else {
        const text = terr(err);
        toast.error(t("bk.importFailed"), { description: text.hint ? `${text.message}. ${text.hint}` : text.message });
      }
    } finally {
      setImporting(false);
    }
  }

  async function onPbeFile(file: File | undefined) {
    if (!file) return;
    if (file.size > 4096) {
      toast.error(t("bk.pbeInvalidFile"), { description: t("bk.pbeInvalidFileHint") });
      return;
    }
    try {
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      setPbeBytes(bytes);
      setPbePassword("");
    } catch {
      toast.error(t("bk.pbeInvalidFile"), { description: t("bk.pbeInvalidFileHint") });
    }
  }

  async function runPbeImport() {
    if (!pbeBytes || !pbePassword || pbeBusy) return;
    setPbeBusy(true);
    try {
      const res = await device.importDkekShareFile(domain, pbeBytes, pbePassword);
      setStatus(res);
      setError(null);
      setNotConfigured(false);
      setPbeBytes(null);
      if (pbeInputRef.current) pbeInputRef.current.value = "";
      if (res.remaining === 0) {
        toast.success(t("bk.dkekComplete"), { description: t("bk.dkekCompleteHint", { kcv: res.kcv_hex }) });
      } else {
        toast.success(t("bk.pbeImported"), { description: t("bk.shareImportedHint", { remaining: res.remaining, total: res.total }) });
      }
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
      } else {
        const text = terr(err);
        toast.error(t("bk.pbeImportFailed"), { description: text.hint ? `${text.message}. ${text.hint}` : text.message });
      }
    } finally {
      setPbeBusy(false);
      setPbePassword("");
    }
  }

  async function runClearShares() {
    setConfirmClear(false);
    setDomainBusy(true);
    try {
      const res = await device.clearDkekDomain(domain);
      setStatus(res);
      setError(null);
      setNotConfigured(false);
      toast.success(t("bk.sharesCleared"), { description: t("bk.sharesClearedHint", { domain, total: res.total }) });
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
      } else {
        const text = terr(err);
        toast.error(t("bk.clearFailed"), { description: text.hint ? `${text.message}. ${text.hint}` : text.message });
      }
    } finally {
      setDomainBusy(false);
    }
  }

  async function runDeleteDomain() {
    setConfirmDelete(false);
    setDomainBusy(true);
    try {
      const msg = await device.deleteDkekDomain(domain);
      toast.success(t("bk.domainDeleted"), { description: msg });
      await load();
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
      } else {
        const text = terr(err);
        toast.error(t("bk.deleteDomainFailed"), { description: text.hint ? `${text.message}. ${text.hint}` : text.message });
      }
    } finally {
      setDomainBusy(false);
    }
  }

  const complete = status !== null && status.total > 0 && status.remaining === 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{t("bk.title")}</h1>
          <p className="text-sm text-muted-foreground">
            {t("bk.sub")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-muted-foreground">
            {t("bk.domain")}{" "}
            <input
              type="number"
              min={0}
              max={15}
              value={domain}
              onChange={(e) => setDomain(Math.min(15, Math.max(0, Number(e.target.value))))}
              className="h-8 w-16 rounded-md border border-border bg-background px-2 text-sm outline-none focus:border-primary"
            />
          </label>
          <Button variant="outline" disabled={!device.online || busy} onClick={() => void load()}>
            <RefreshCw size={15} /> {t("common.refresh")}
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>
            <KeyRound size={16} className="text-primary" /> {t("bk.dkekTitle", { domain })}
          </CardTitle>
          <CardDescription>{t("bk.dkekSub")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-0.5">
          {!reader ? (
            <NA />
          ) : notConfigured ? (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                {t("bk.notConfigured", { domain })}
              </p>
              <div className="flex items-center gap-2">
                <label className="text-xs text-muted-foreground">
                  {t("bk.sharesLabel")}{" "}
                  <input
                    type="number"
                    min={1}
                    max={8}
                    value={setupCount}
                    onChange={(e) => setSetupCount(Math.min(8, Math.max(1, Number(e.target.value))))}
                    className="h-8 w-16 rounded-md border border-border bg-background px-2 text-sm outline-none focus:border-primary"
                  />
                </label>
                <Button variant="primary" disabled={!device.online || settingUp} onClick={() => void runSetup()}>
                  {settingUp ? t("bk.creating") : t("bk.createDomain", { domain })}
                </Button>
              </div>
            </div>
          ) : error ? (
            <p className="text-sm text-red-500">{error}</p>
          ) : status === null ? (
            <p className="text-sm text-muted-foreground">{busy ? t("common.loading") : t("common.none")}</p>
          ) : status.total === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("bk.noDkek")}
            </p>
          ) : (
            <>
              <InfoRow icon={Archive} label={t("bk.sharesLabel")}>
                {complete ? (
                  <Badge variant="success">
                    {t("bk.sharesDone", { done: status.total - status.remaining, total: status.total })}
                  </Badge>
                ) : (
                  <Badge variant="warning">
                    {t("bk.sharesProgress", { done: status.total - status.remaining, total: status.total })}
                  </Badge>
                )}
              </InfoRow>
              <InfoRow icon={KeyRound} label={t("bk.kcv")}>
                {!complete ? (
                  <span className="text-xs text-muted-foreground">{t("bk.kcvIncomplete")}</span>
                ) : status.kcv_hex === "0000000000000000" ? (
                  !device.unlocked ? (
                    <span className="flex items-center gap-2 text-xs text-muted-foreground">
                      {t("bk.kcvLoginRequired")}
                      <button
                        type="button"
                        onClick={() => device.requestPin()}
                        className="text-primary underline-offset-2 hover:underline"
                      >
                        {t("bk.kcvUnlock")}
                      </button>
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground">{t("bk.kcvUnavailable")}</span>
                  )
                ) : (
                  <span className="font-mono text-xs" title={t("bk.kcvTitle")}>
                    {status.kcv_hex}
                  </span>
                )}
              </InfoRow>
              <p className="pt-1 text-xs text-muted-foreground">
                {t("bk.kcvExplain")}
              </p>
              {status.has_xkek && (
                <p className="pt-1 text-xs text-muted-foreground">{t("bk.xkek")}</p>
              )}
              <div className="flex flex-wrap gap-2 pt-3">
                <Button
                  variant="outline"
                  disabled={!device.online || busy || domainBusy}
                  onClick={() => setConfirmClear(true)}
                >
                  {t("bk.clearSharesBtn")}
                </Button>
                <Button
                  variant="ghost"
                  disabled={!device.online || busy || domainBusy}
                  onClick={() => setConfirmDelete(true)}
                >
                  {t("bk.deleteDomainBtn")}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {confirmClear && (
        <ConfirmDialog
          title={t("bk.clearSharesTitle", { domain })}
          description={t("bk.clearSharesDesc", { domain })}
          confirmLabel={t("bk.clearSharesConfirm")}
          danger
          busy={domainBusy}
          onConfirm={() => void runClearShares()}
          onCancel={() => {
            if (!domainBusy) setConfirmClear(false);
          }}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title={t("bk.deleteDomainTitle", { domain })}
          description={t("bk.deleteDomainDesc", { domain })}
          confirmLabel={t("bk.deleteDomainConfirm")}
          danger
          busy={domainBusy}
          onConfirm={() => void runDeleteDomain()}
          onCancel={() => {
            if (!domainBusy) setConfirmDelete(false);
          }}
        />
      )}

      <div className="grid gap-5 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>
              <Dices size={16} className="text-primary" /> {t("bk.genTitle")}
            </CardTitle>
            <CardDescription>
              {t("bk.genSub")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center gap-2">
              <label className="text-xs text-muted-foreground">
                {t("bk.count")}{" "}
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={genCount}
                  onChange={(e) => setGenCount(Math.min(8, Math.max(1, Number(e.target.value))))}
                  className="h-8 w-16 rounded-md border border-border bg-background px-2 text-sm outline-none focus:border-primary"
                />
              </label>
              <Button variant="outline" onClick={generate}>
                <Dices size={15} /> {t("bk.generate")}
              </Button>
              {freshShares && (
                <Button variant="ghost" onClick={() => setFreshShares(null)}>
                  {t("bk.discard")}
                </Button>
              )}
            </div>
            {freshShares && (
              <div className="space-y-2">
                <p className="text-xs font-semibold text-amber-500">
                  {t("bk.secretWarn")}
                </p>
                {freshShares.map((s, i) => (
                  <div key={i} className="flex items-center gap-2 rounded border border-border/50 p-2">
                    <span className="text-xs text-muted-foreground">#{i + 1}</span>
                    <code className="min-w-0 flex-1 break-all font-mono text-[11px]">{s}</code>
                    <button
                      title={t("bk.copyShare", { n: i + 1 })}
                      onClick={() => void copyShare(s, i)}
                      className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Copy size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>
              <Upload size={16} className="text-primary" /> {t("bk.importTitle")}
            </CardTitle>
            <CardDescription>{t("bk.importSub")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <textarea
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              spellCheck={false}
              rows={3}
              placeholder={t("bk.sharePh")}
              className="w-full rounded-md border border-border bg-background p-2 font-mono text-xs outline-none focus:border-primary"
            />
            <Button variant="primary" disabled={!device.online || importing} onClick={() => void runImport()}>
              {importing ? t("bk.importing") : t("bk.importBtn")}
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>
            <Upload size={16} className="text-primary" /> {t("bk.pbeTitle")}
          </CardTitle>
          <CardDescription>{t("bk.pbeSub")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <input
            ref={pbeInputRef}
            type="file"
            accept=".pbe,.pbe.txt,.txt,application/octet-stream"
            className="hidden"
            onChange={(e) => void onPbeFile(e.target.files?.[0])}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              disabled={!device.online || pbeBusy}
              onClick={() => {
                if (pbeInputRef.current) pbeInputRef.current.value = "";
                pbeInputRef.current?.click();
              }}
            >
              <Upload size={15} /> {t("bk.pbeChoose")}
            </Button>
            <span className="text-xs text-muted-foreground">
              {pbeBytes ? t("bk.pbeSelected", { n: pbeBytes.length }) : t("bk.pbeNoFile")}
            </span>
          </div>
          <input
            type="password"
            autoComplete="off"
            value={pbePassword}
            disabled={!pbeBytes || pbeBusy}
            onChange={(e) => setPbePassword(e.currentTarget.value)}
            placeholder={t("bk.pbePasswordPh")}
            className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-primary"
          />
          <Button
            variant="primary"
            disabled={!device.online || pbeBusy || !pbeBytes || pbePassword.length === 0}
            onClick={() => void runPbeImport()}
          >
            {pbeBusy ? t("bk.pbeImporting") : t("bk.pbeImportBtn")}
          </Button>
        </CardContent>
      </Card>

      <WrapCard
        device={device}
        domain={domain}
        dkekComplete={complete}
        kcv={complete && status && status.kcv_hex !== "0000000000000000" ? status.kcv_hex : null}
      />
      <RestoreCard
        device={device}
        dkekKey={`${status?.domain ?? "x"}:${status?.total ?? 0}:${status?.remaining ?? 0}:${status?.kcv_hex ?? ""}`}
      />
    </div>
  );
}

function WrapCard({
  device,
  domain,
  kcv,
  dkekComplete,
}: {
  device: DeviceState;
  domain: number;
  kcv: string | null;
  dkekComplete: boolean;
}) {
  const { t, terr } = useLang();
  const [keys, setKeys] = useState<KeyEntry[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [binBusy, setBinBusy] = useState<number | null>(null);
  const [results, setResults] = useState<{ id: number; ok: boolean; text: string }[]>([]);
  const reader = device.live.reader;
  const serial = device.device.serial;

  const loadKeys = useCallback(async () => {
    if (!reader) {
      setKeys(null);
      return;
    }
    try {
      setKeys(await tauriApi.keys(reader));
    } catch {
      setKeys(null);
    }
  }, [reader]);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  const wrappable = (keys ?? []).filter((k) => k.fid.startsWith("CC") && k.id !== 0);

  async function runBackup() {
    if (!reader || wrappable.length === 0) return;
    if (!dkekComplete) {
      toast.error(t("bk.noDkekToast"), { description: t("bk.noDkekToastHint") });
      return;
    }
    setBusy(true);
    const out: { id: number; ok: boolean; text: string }[] = [];
    const bundleKeys: BundleKey[] = [];
    for (const k of wrappable) {
      try {
        const blobHex = await device.wrapKey(k.id);
        const rec = loadGenRecord(serial, k.id);
        bundleKeys.push({
          id: k.id,
          // Device PRKD label is authoritative; do not fall back to a
          // possibly stale local generation record.
          label: k.label ?? null,
          kind: rec?.kind ?? "unknown",
          detail: rec?.detail ?? "",
          blobHex,
          keyDomain: rec?.keyDomain ?? null,
        });
        out.push({ id: k.id, ok: true, text: t("bk.wrappedBytes", { n: blobHex.length / 2 }) });
      } catch (e) {
        const err = e as DeviceError;
        if (err?.auth_required) {
          toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
          out.push({ id: k.id, ok: false, text: t("bk.restoreStopped") });
          break;
        }
        const text = terr(err);
        out.push({ id: k.id, ok: false, text: text.hint ? `${text.message}. ${text.hint}` : text.message });
      }
      setResults(out.map((r) => ({ ...r })));
    }
    setResults(out);
    setBusy(false);
    if (bundleKeys.length > 0) {
      const bundle: BackupBundle = {
        app: "pico-hsm-app",
        format: 1,
        created: new Date().toISOString(),
        boardSerial: serial,
        dkekKcv: kcv ?? "0000000000000000",
        domain,
        keys: bundleKeys,
      };
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `picohsm-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(t("bk.backupDownloaded"), {
        description: t("bk.backupDownloadedHint", { done: bundleKeys.length, total: wrappable.length }),
      });
    }
    await loadKeys();
  }

  async function exportOpensc(k: KeyEntry) {
    if (binBusy !== null) return;
    setBinBusy(k.id);
    try {
      const res = await device.wrapKeyOpensc(k.id);
      const bytes = new Uint8Array(res.file_bytes);
      const blob = new Blob([bytes], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const base = (res.label ?? k.label ?? `key-${k.id}`).replace(/[^\w.-]+/g, "_");
      const name = `${base}-${k.id}.bin`;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(t("bk.openscExported"), {
        description: t("bk.openscExportedHint", { name }),
      });
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
      } else {
        const text = terr(err);
        toast.error(t("bk.openscExportFailed"), {
          description: text.hint ? `${text.message}. ${text.hint}` : text.message,
        });
      }
    } finally {
      setBinBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <Download size={16} className="text-primary" /> {t("bk.wrapTitle")}
        </CardTitle>
        <CardDescription>
          {t("bk.wrapSub")}{" "}
          {dkekComplete ? (
            kcv ? (
              <>
                {t("bk.wrapKcv", { kcv })} <span className="font-mono">{kcv}</span>
              </>
            ) : (
              <span className="text-amber-500">
                {device.unlocked ? t("bk.wrapKcvUnavailable") : t("bk.wrapKcvLogin")}
              </span>
            )
          ) : (
            t("bk.wrapSubNoDkek")
          )}{" "}
          {t("bk.wrapTail")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!reader ? (
          <NA />
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {wrappable.length === 0 ? t("bk.noKeys") : t("bk.keysToBackup", { count: wrappable.length, ids: wrappable.map((k) => k.id).join(", ") })}
            </p>
            <Button variant="primary" disabled={!device.online || busy || wrappable.length === 0} onClick={() => void runBackup()}>
              {busy ? t("bk.wrapping") : t("bk.backupBtn")}
            </Button>
            {results.length > 0 && (
              <ul className="space-y-1 text-sm">
                {results.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3">
                    <span className="font-mono">ID {r.id}</span>
                    {r.ok ? (
                      <Badge variant="success">{t("bk.wrapped")}</Badge>
                    ) : (
                      <Badge variant="destructive" title={r.text}>
                        {t("bk.skipped")}
                      </Badge>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {results.some((r) => !r.ok) && (
              <p className="text-xs text-muted-foreground">
                {results.filter((r) => !r.ok).map((r) => `ID ${r.id}: ${r.text}`).join(" · ")}
              </p>
            )}
            {wrappable.length > 0 && (
              <div className="space-y-2 rounded-lg border border-border p-3">
                <p className="text-sm font-medium">{t("bk.openscExportTitle")}</p>
                <p className="text-xs text-muted-foreground">{t("bk.openscExportHint")}</p>
                <ul className="space-y-1">
                  {wrappable.map((k) => (
                    <li key={k.id} className="flex items-center justify-between gap-3 text-sm">
                      <span className="font-mono">
                        ID {k.id}{" "}
                        <span className="font-sans text-muted-foreground">{k.label ?? ""}</span>
                      </span>
                      <Button
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        disabled={!device.online || busy || binBusy !== null}
                        onClick={() => void exportOpensc(k)}
                      >
                        <Download size={13} />{" "}
                        {binBusy === k.id ? t("bk.openscExporting") : t("bk.openscExportBtn")}
                      </Button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

interface RestoreResult {
  id: number;
  ok: boolean;
  text: string;
  note?: string | null;
}

function RestoreCard({ device, dkekKey }: { device: DeviceState; dkekKey: string }) {
  const { t, terr } = useLang();
  const [bundle, setBundle] = useState<BackupBundle | null>(null);
  const [opensc, setOpensc] = useState<{ info: OpenscWrappedInfo; fileName: string } | null>(null);
  const [restoreId, setRestoreId] = useState(1);
  const [occupied, setOccupied] = useState<number[]>([]);
  const [domains, setDomains] = useState<KeyDomainInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmingOpensc, setConfirmingOpensc] = useState(false);
  const [results, setResults] = useState<RestoreResult[]>([]);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const reader = device.live.reader;
  const serial = device.device.serial;
  const unlocked = device.unlocked;
  const deviceRef = useRef(device);
  deviceRef.current = device;

  const loadDomains = useCallback(async () => {
    if (!reader) {
      setDomains(null);
      return;
    }
    try {
      setDomains(await deviceRef.current.listKeyDomainsAuth());
    } catch {
      try {
        setDomains(await tauriApi.listKeyDomains(reader));
      } catch {
        setDomains(null);
      }
    }
  }, [reader]);

  useEffect(() => {
    void loadDomains();
  }, [loadDomains, unlocked, dkekKey]);

  function errText(e: unknown): string {
    const text = terr(e as DeviceError);
    return text.hint ? `${text.message}. ${text.hint}` : text.message;
  }

  async function applyRestoredLabel(id: number, label: string | null | undefined): Promise<string | null> {
    const value = label?.trim();
    if (!value) return null;
    try {
      await device.renameLabel(labelFid(id), value);
      return null;
    } catch (e) {
      return `${t("bk.labelApplyFailed")}: ${errText(e)}`;
    }
  }

  async function currentOccupied(): Promise<Set<number>> {
    let current: KeyEntry[] = [];
    try {
      current = reader ? await tauriApi.keys(reader) : [];
    } catch {
      current = [];
    }
    const set = new Set(current.filter((k) => k.fid.startsWith("CC")).map((k) => k.id));
    setOccupied(Array.from(set));
    return set;
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    // Cap before reading: safety against accidental multi-GB picks.
    if (file.size > 5 * 1024 * 1024) {
      toast.error(t("bk.fileTooLarge"), { description: t("bk.fileTooLargeHint") });
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let i = 0;
      if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
      while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
      const looksJson = i < bytes.length && bytes[i] === 0x7b; // '{'
      if (!looksJson) {
        try {
          const info = await tauriApi.parseOpenscWrappedKey(Array.from(bytes));
          setBundle(null);
          setOpensc({ info, fileName: file.name });
          setResults([]);
          const occ = await currentOccupied();
          setRestoreId(firstFreeId(occ));
          void loadDomains();
        } catch (e) {
          toast.error(t("bk.openscInvalid"), { description: errText(e) });
        }
        return;
      }
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!isBundle(parsed)) {
        toast.error(t("bk.invalidBackup"), { description: t("bk.invalidBackupHint") });
        return;
      }
      setOpensc(null);
      setBundle(parsed);
      setResults([]);
      void loadDomains();
    } catch {
      toast.error(t("bk.invalidBackup"), { description: t("bk.invalidJson") });
    }
  }

  async function runRestore() {
    if (!bundle || !reader) return;
    setConfirming(false);
    if (!hasCompleteDkek) {
      toast.error(t("bk.noDkekToast"), { description: t("bk.restoreNoDkek") });
      return;
    }
    setBusy(true);
    const out: RestoreResult[] = [];
    const occupiedSet = await currentOccupied();
    for (const k of bundle.keys) {
      if (occupiedSet.has(k.id)) {
        out.push({ id: k.id, ok: false, text: t("bk.occupiedSkip") });
        continue;
      }
      try {
        const msg = await device.unwrapKey(k.id, k.blobHex);
        occupiedSet.add(k.id);
        const label = k.label?.trim() ?? null;
        const labelErr = await applyRestoredLabel(k.id, label);
        if (serial) {
          const kind = k.kind === "aes" || k.kind === "rsa" || k.kind === "ec" ? k.kind : null;
          if (kind && k.detail) {
            saveGenRecord(serial, k.id, {
              kind,
              detail: k.detail,
              label,
              counter: null,
              algorithms: null,
              purpose: null,
              keyDomain: k.keyDomain ?? null,
              spkiHex: null,
            });
          } else {
            deleteGenRecord(serial, k.id);
          }
        }
        out.push({ id: k.id, ok: true, text: msg, note: labelErr });
      } catch (e) {
        const err = e as DeviceError;
        if (err?.auth_required) {
          toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
          out.push({ id: k.id, ok: false, text: t("bk.restoreStopped") });
          break;
        }
        out.push({ id: k.id, ok: false, text: errText(err) });
      }
      setResults(out.map((r) => ({ ...r })));
    }
    setResults(out);
    setBusy(false);
  }

  async function runOpenscRestore() {
    if (!opensc || !reader) return;
    setConfirmingOpensc(false);
    if (!hasCompleteDkek) {
      toast.error(t("bk.noDkekToast"), { description: t("bk.restoreNoDkek") });
      return;
    }
    const id = restoreId;
    if (!Number.isInteger(id) || id < 1 || id > 255) {
      toast.error(t("bk.openscIdBad"));
      return;
    }
    setBusy(true);
    const out: RestoreResult[] = [];
    const occupiedSet = await currentOccupied();
    if (occupiedSet.has(id)) {
      out.push({ id, ok: false, text: t("bk.occupiedSkip") });
      setResults(out);
      setBusy(false);
      return;
    }
    try {
      const msg = await device.unwrapKey(id, opensc.info.key_blob_hex);
      let note = await applyRestoredLabel(id, opensc.info.label);
      if (opensc.info.x509_cert_der) {
        try {
          await device.importCert(id, opensc.info.x509_cert_der);
        } catch (e) {
          const m = `${t("bk.certApplyFailed")}: ${errText(e)}`;
          note = note ? `${note}; ${m}` : m;
        }
      } else if (opensc.info.cert_kind === "cvc") {
        note = t("bk.openscCvcNote");
      }
      // No app generation metadata exists in an OpenSC file; remove any old
      // record for this ID so stale label/type data cannot resurface.
      deleteGenRecord(serial, id);
      out.push({ id, ok: true, text: msg, note });
      toast.success(t("bk.openscRestored"), { description: `ID ${id}` });
      await currentOccupied();
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
        out.push({ id, ok: false, text: t("bk.restoreStopped") });
      } else {
        out.push({ id, ok: false, text: errText(err) });
      }
    }
    setResults(out);
    setBusy(false);
  }

  const readyDomains = (domains ?? []).filter(
    (d) => d.state === "configured" && d.total >= 1 && d.total <= 8 && d.remaining === 0,
  );
  const hasCompleteDkek = readyDomains.length > 0;
  const readyKcvs = readyDomains
    .map((d) => d.kcv_hex.toUpperCase())
    .filter((k) => k !== "" && k !== "0000000000000000");
  const bundleKcv = (bundle?.dkekKcv ?? "").toUpperCase();
  const bundleKcvMismatch =
    !!bundle &&
    readyKcvs.length > 0 &&
    bundleKcv !== "" &&
    bundleKcv !== "0000000000000000" &&
    !readyKcvs.includes(bundleKcv);
  const domainSummary = readyDomains
    .map((d) =>
      d.kcv_hex !== "" && d.kcv_hex !== "0000000000000000"
        ? `Domain ${d.domain} (${d.total}/${d.total}) · ${d.kcv_hex}`
        : `Domain ${d.domain} (${d.total}/${d.total}, ${t("bk.kcvLoginShort")})`,
    )
    .join(", ");
  const openscIdValid =
    Number.isInteger(restoreId) && restoreId >= 1 && restoreId <= 255 && !occupied.includes(restoreId);
  const certSummary =
    opensc?.info.cert_kind === "x509"
      ? t("bk.openscCertX509")
      : opensc?.info.cert_kind === "cvc"
        ? t("bk.openscCertCvc")
        : t("bk.openscCertUnknown");

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <Upload size={16} className="text-primary" /> {t("bk.restoreTitle")}
        </CardTitle>
        <CardDescription>{t("bk.restoreSub")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <input
          ref={fileRef}
          type="file"
          accept=".json,.bin,application/json,application/octet-stream"
          className="hidden"
          onChange={(e) => void onFile(e.target.files?.[0])}
        />
        <Button
          variant="outline"
          disabled={!device.online || busy}
          onClick={() => {
            if (fileRef.current) fileRef.current.value = "";
            fileRef.current?.click();
          }}
        >
          <Upload size={15} /> {t("bk.chooseFile")}
        </Button>
        {reader && (
          <div className="rounded-lg border border-border p-2 text-xs">
            {domains === null ? (
              <span className="text-muted-foreground">{t("bk.restoreDkekChecking")}</span>
            ) : hasCompleteDkek ? (
              <div className="space-y-1">
                <p className="text-emerald-500">
                  {t("bk.restoreDkekReady", { domains: domainSummary })}
                </p>
                {!device.unlocked && (
                  <p className="text-amber-500">
                    {t("bk.restoreDkekLogin")}{" "}
                    <button
                      type="button"
                      onClick={() => device.requestPin()}
                      className="text-primary underline-offset-2 hover:underline"
                    >
                      {t("bk.kcvUnlock")}
                    </button>
                  </p>
                )}
                {bundleKcvMismatch && (
                  <p className="text-amber-500">
                    {t("bk.restoreKcvMismatch", { kcv: bundle?.dkekKcv ?? "" })}
                  </p>
                )}
              </div>
            ) : (
              <p className="text-red-500">{t("bk.restoreNoDkek")}</p>
            )}
          </div>
        )}
        {bundle && (
          <div className="space-y-2 text-sm">
            <p className="text-muted-foreground">
              {t("bk.bundleMeta", { count: bundle.keys.length, date: bundle.created.slice(0, 10) })}
              {bundle.boardSerial ? ` ${t("bk.bundleBoard", { serial: bundle.boardSerial.slice(-8) })}` : ""} · DKEK KCV{" "}
              <span className="font-mono text-xs">{bundle.dkekKcv}</span>
            </p>
            <p className="text-xs text-amber-500">
              {t("bk.restoreHint")}
            </p>
            <ul className="space-y-1">
              {bundle.keys.map((k) => {
                const r = results.find((x) => x.id === k.id);
                return (
                  <li key={k.id} className="flex items-center justify-between gap-3">
                    <span className="font-mono">
                      ID {k.id} <span className="font-sans text-muted-foreground">{k.label ?? k.kind}</span>
                    </span>
                    {!r ? (
                      <span className="text-xs text-muted-foreground">{t("bk.restorePending")}</span>
                    ) : r.ok ? (
                      <Badge variant="success">{t("bk.restored")}</Badge>
                    ) : (
                      <Badge variant="destructive" title={r.text}>
                        {t("bk.skipped")}
                      </Badge>
                    )}
                  </li>
                );
              })}
            </ul>
            <Button
              variant="primary"
              disabled={!device.online || busy || !hasCompleteDkek}
              onClick={() => setConfirming(true)}
            >
              {busy ? t("bk.restoring") : t("bk.restoreBtn", { count: bundle.keys.length })}
            </Button>
          </div>
        )}
        {opensc && (
          <div className="space-y-2 text-sm">
            <p className="font-medium">{t("bk.openscFileMeta", { name: opensc.fileName })}</p>
            <p className="text-xs text-muted-foreground">
              {t("bk.openscPreview", {
                bytes: opensc.info.key_blob_hex.length / 2,
                label: opensc.info.label ?? t("bk.openscNoLabel"),
              })}
            </p>
            {opensc.info.has_cert && (
              <Badge variant="outline">{t("bk.openscCertSummary", { kind: certSummary })}</Badge>
            )}
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>{t("bk.openscTargetId")}</span>
              <input
                type="number"
                min={1}
                max={255}
                value={restoreId}
                disabled={busy}
                onChange={(e) => setRestoreId(Number(e.target.value))}
                className="h-8 w-20 rounded-lg border border-border bg-background px-2 text-sm text-foreground outline-none focus:border-primary"
              />
            </label>
            {!openscIdValid && (
              <p className="text-xs text-red-500">
                {Number.isInteger(restoreId) && restoreId >= 1 && restoreId <= 255
                  ? t("bk.openscIdOccupied", { id: restoreId })
                  : t("bk.openscIdBad")}
              </p>
            )}
            <p className="text-xs text-amber-500">{t("bk.restoreHint")}</p>
            <Button
              variant="primary"
              disabled={!device.online || busy || !openscIdValid || !hasCompleteDkek}
              onClick={() => setConfirmingOpensc(true)}
            >
              {busy ? t("bk.restoreOpenscBusy") : t("bk.openscRestoreBtn", { id: restoreId })}
            </Button>
          </div>
        )}
        {results.some((r) => r.note) && (
          <p className="text-xs text-amber-500">
            {results
              .filter((r) => r.note)
              .map((r) => `ID ${r.id}: ${r.note}`)
              .join(" · ")}
          </p>
        )}
        {results.some((r) => !r.ok) && (
          <p className="text-xs text-muted-foreground">
            {results.filter((r) => !r.ok).map((r) => `ID ${r.id}: ${r.text}`).join(" · ")}
          </p>
        )}
      </CardContent>

      {confirming && bundle && (
        <ConfirmDialog
          title={t("bk.restoreConfirmTitle", { count: bundle.keys.length })}
          description={t("bk.restoreConfirmDesc")}
          confirmLabel={t("bk.restoreConfirmBtn")}
          danger
          busy={busy}
          onConfirm={() => void runRestore()}
          onCancel={() => {
            if (!busy) setConfirming(false);
          }}
        />
      )}
      {confirmingOpensc && opensc && (
        <ConfirmDialog
          title={t("bk.openscRestoreTitle", { id: restoreId })}
          description={t("bk.openscRestoreDesc")}
          confirmLabel={t("bk.openscRestoreConfirm")}
          danger
          busy={busy}
          onConfirm={() => void runOpenscRestore()}
          onCancel={() => {
            if (!busy) setConfirmingOpensc(false);
          }}
        />
      )}
    </Card>
  );
}
