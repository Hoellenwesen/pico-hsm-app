import { useCallback, useEffect, useRef, useState } from "react";
import { Database, Download, Lock, RefreshCw, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/Card";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ModalCancel, ModalShell } from "../components/ui/ModalShell";
import { useLang } from "../lib/i18n/LangContext";
import type { DataObjectEntry, DeviceError } from "../lib/tauri";
import type { DeviceState } from "../hooks/useDevice";

const MAX_DATA_OBJECT_BYTES = 16_384;

function ImportDialog({
  device,
  onClose,
  onDone,
}: {
  device: DeviceState;
  onClose: () => void;
  onDone: () => void;
}) {
  const [label, setLabel] = useState("");
  const [application, setApplication] = useState("pico-hsm-app");
  const [isProtected, setIsProtected] = useState(false);
  const [bytes, setBytes] = useState<number[] | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const { t, terr } = useLang();
  const inputCls =
    "h-9 w-full rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-primary";
  const printable = (s: string) => s.length <= 64 && !/[\x00-\x1F\x7F]/.test(s);
  const labelOk = label.trim().length >= 1 && printable(label.trim());
  const appOk = application.trim() === "" || printable(application.trim());
  const sizeOk = bytes !== null && bytes.length >= 1 && bytes.length <= MAX_DATA_OBJECT_BYTES;
  const canSubmit = device.online && !busy && labelOk && appOk && sizeOk;

  async function onFile(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_DATA_OBJECT_BYTES) {
      toast.error(t("data.sizeTooLarge"));
      return;
    }
    try {
      const data = Array.from(new Uint8Array(await file.arrayBuffer()));
      setBytes(data);
      setFileName(file.name);
    } catch {
      toast.error(t("data.importFailed"), { description: t("data.badFile") });
    }
  }

  async function submit() {
    if (!canSubmit || !bytes) return;
    setBusy(true);
    try {
      await device.importDataObject(label.trim(), application.trim(), isProtected, bytes);
      toast.success(t("data.imported"), { description: label.trim() });
      onDone();
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
      } else {
        const text = terr(err);
        toast.error(t("data.importFailed"), { description: text.hint ? `${text.message}. ${text.hint}` : text.message });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell onCancel={onClose} busy={busy}>
      <CardHeader>
        <CardTitle>
          <Upload size={16} className="text-primary" /> {t("data.importTitle")}
        </CardTitle>
        <CardDescription>{t("data.importSub")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">{t("data.label")}</span>
          <input value={label} maxLength={64} disabled={busy} onChange={(e) => setLabel(e.target.value)} className={inputCls} />
          {!labelOk && label !== "" && <span className="text-xs text-red-500">{t("data.labelBad")}</span>}
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">{t("data.application")}</span>
          <input value={application} maxLength={64} disabled={busy} onChange={(e) => setApplication(e.target.value)} className={inputCls} />
        </label>
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={isProtected}
            disabled={busy}
            onChange={(e) => setIsProtected(e.target.checked)}
            className="mt-1 h-4 w-4 accent-current"
          />
          <span>
            <span className="font-medium">{t("data.protected")}</span>
            <span className="block text-xs text-muted-foreground">{t("data.protectedHint")}</span>
          </span>
        </label>
        <input
          ref={fileRef}
          type="file"
          className="hidden"
          onChange={(e) => void onFile(e.target.files?.[0])}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              if (fileRef.current) fileRef.current.value = "";
              fileRef.current?.click();
            }}
          >
            <Upload size={15} /> {t("data.chooseFile")}
          </Button>
          <span className="text-xs text-muted-foreground">
            {bytes ? t("data.selected", { n: bytes.length, name: fileName ?? "" }) : t("data.noFile")}
          </span>
        </div>
        {bytes !== null && bytes.length === 0 && <p className="text-xs text-red-500">{t("data.invalidSize")}</p>}
        {bytes !== null && bytes.length > MAX_DATA_OBJECT_BYTES && <p className="text-xs text-red-500">{t("data.sizeTooLarge")}</p>}
        <div className="flex gap-2 pt-1">
          <Button variant="primary" disabled={!canSubmit} onClick={() => void submit()}>
            {busy ? t("data.importing") : t("data.importBtn")}
          </Button>
          <ModalCancel onCancel={onClose} busy={busy} />
        </div>
      </CardContent>
    </ModalShell>
  );
}

export function DataObjects({ device }: { device: DeviceState }) {
  const { t, terr } = useLang();
  const [entries, setEntries] = useState<DataObjectEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DataObjectEntry | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const reader = device.live.reader;
  const deviceRef = useRef(device);
  deviceRef.current = device;

  const load = useCallback(async () => {
    if (!reader) {
      setEntries(null);
      setError(null);
      return;
    }
    setBusy(true);
    try {
      setEntries(await deviceRef.current.listDataObjects());
      setError(null);
    } catch (e) {
      const text = terr(e as DeviceError);
      setEntries(null);
      setError(text.hint ? `${text.message}. ${text.hint}` : text.message);
    } finally {
      setBusy(false);
    }
  }, [reader, terr]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onExport(entry: DataObjectEntry) {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const res = await device.exportDataObject(entry.descriptor_fid);
      const hex = res.data_hex;
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      const blob = new Blob([bytes], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const safe = (res.label || "data-object").replace(/[^\w.-]+/g, "_");
      a.download = `${safe}.bin`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(t("data.exported"), { description: t("data.exportedHint", { name: `${safe}.bin` }) });
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
      } else {
        const text = terr(err);
        toast.error(t("data.exportFailed"), { description: text.hint ? `${text.message}. ${text.hint}` : text.message });
      }
    } finally {
      setActionBusy(false);
    }
  }

  async function runDelete() {
    if (!deleteTarget) return;
    setActionBusy(true);
    try {
      const msg = await device.deleteDataObject(deleteTarget.descriptor_fid, deleteTarget.data_fid);
      setDeleteTarget(null);
      toast.success(t("data.deleted"), { description: msg });
      await load();
    } catch (e) {
      const err = e as DeviceError;
      if (err?.auth_required) {
        toast.info(t("common.loginRequired"), { description: t("common.loginAgain") });
      } else {
        const text = terr(err);
        toast.error(t("data.deleteFailed"), { description: text.hint ? `${text.message}. ${text.hint}` : text.message });
      }
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">{t("data.title")}</h1>
          <p className="text-sm text-muted-foreground">{t("data.sub")}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" disabled={!device.online || busy} onClick={() => void load()}>
            <RefreshCw size={15} /> {t("common.refresh")}
          </Button>
          <Button variant="primary" disabled={!device.online || busy} onClick={() => setShowImport(true)}>
            <Upload size={15} /> {t("data.import")}
          </Button>
        </div>
      </div>

      <p className="rounded-lg bg-amber-500/10 p-3 text-xs text-amber-500">{t("data.note")}</p>

      <Card>
        <CardHeader>
          <CardTitle>
            <Database size={16} className="text-primary" /> {t("data.listTitle")}
          </CardTitle>
          <CardDescription>{t("data.listSub")}</CardDescription>
        </CardHeader>
        <CardContent>
          {!device.online ? (
            <p className="text-sm text-muted-foreground">{t("app.connectFirst")}</p>
          ) : error ? (
            <p className="text-sm text-red-500">{error}</p>
          ) : entries === null ? (
            <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
          ) : entries.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("data.empty")}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">{t("data.label")}</th>
                    <th className="py-2 pr-4 font-medium">{t("data.application")}</th>
                    <th className="py-2 pr-4 font-medium">{t("data.type")}</th>
                    <th className="py-2 pr-4 font-medium">{t("data.size")}</th>
                    <th className="py-2 pr-4 font-medium">{t("data.fid")}</th>
                    <th className="py-2 pr-4 font-medium">{t("data.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((e) => (
                    <tr key={e.descriptor_fid} className="border-b border-border/50 last:border-0 hover:bg-muted/40">
                      <td className="py-2 pr-4 font-medium">{e.label}</td>
                      <td className="py-2 pr-4 text-muted-foreground">{e.application || "—"}</td>
                      <td className="py-2 pr-4">
                        {e.protected ? (
                          <Badge variant="warning" title={t("data.protectedHint")}>
                            <Lock size={11} /> {t("data.protectedBadge")}
                          </Badge>
                        ) : (
                          <Badge variant="outline">{t("data.publicBadge")}</Badge>
                        )}
                      </td>
                      <td className="py-2 pr-4 font-mono text-xs">{e.size != null ? `${e.size} B` : "—"}</td>
                      <td className="py-2 pr-4 font-mono text-xs">
                        {e.data_fid} / {e.descriptor_fid}
                      </td>
                      <td className="py-2 pr-4">
                        <span className="flex items-center gap-1">
                          <button
                            title={t("data.exportTitle")}
                            disabled={actionBusy}
                            onClick={() => void onExport(e)}
                            className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
                          >
                            <Download size={14} />
                          </button>
                          <button
                            title={t("data.deleteBtn")}
                            disabled={actionBusy}
                            onClick={() => setDeleteTarget(e)}
                            className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
                          >
                            <Trash2 size={14} />
                          </button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {showImport && (
        <ImportDialog
          device={device}
          onClose={() => setShowImport(false)}
          onDone={() => {
            setShowImport(false);
            void load();
          }}
        />
      )}
      {deleteTarget && (
        <ConfirmDialog
          title={t("data.deleteTitle", { label: deleteTarget.label })}
          description={t("data.deleteDesc", { fid: deleteTarget.data_fid })}
          confirmLabel={t("data.deleteConfirm")}
          danger
          busy={actionBusy}
          onConfirm={() => void runDelete()}
          onCancel={() => {
            if (!actionBusy) setDeleteTarget(null);
          }}
        />
      )}
    </div>
  );
}
