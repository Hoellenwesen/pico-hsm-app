import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { Sidebar, type TabId } from "./components/layout/Sidebar";
import { PinDialog } from "./components/PinDialog";
import { Certificates } from "./pages/Certificates";
import { DataObjects } from "./pages/DataObjects";
import { Dashboard } from "./pages/Dashboard";
import { DeviceConfig } from "./pages/DeviceConfig";
import { Backup } from "./pages/Backup";
import { Firmware } from "./pages/Firmware";
import { Keys } from "./pages/Keys";
import { Logs } from "./pages/Logs";
import { LangProvider } from "./lib/i18n/LangContext";
import { useDevice } from "./hooks/useDevice";

export default function App() {
  return (
    <LangProvider>
      <Shell />
    </LangProvider>
  );
}

function Shell() {
  const [tab, setTab] = useState<TabId>("dashboard");
  const [dark, setDark] = useState(true);
  const device = useDevice();

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  // Offline, only the dashboard is navigable — bounce back from gated tabs.
  const online = device.online;
  useEffect(() => {
    if (!online) setTab("dashboard");
  }, [online]);

  return (
    <div className="flex h-screen overflow-hidden bg-background text-foreground">
      <Sidebar active={tab} onNavigate={setTab} device={device} dark={dark} onToggleTheme={() => setDark((v) => !v)} />
      <main className="min-w-0 flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-6xl">
          {tab === "dashboard" && <Dashboard device={device} onSetup={() => setTab("device")} />}
          {tab === "keys" && <Keys device={device} />}
          {tab === "certs" && <Certificates device={device} />}
          {tab === "data" && <DataObjects device={device} />}
          {tab === "backup" && <Backup device={device} />}
          {tab === "device" && <DeviceConfig device={device} />}
          {tab === "firmware" && <Firmware device={device} />}
          {tab === "logs" && <Logs />}
        </div>
      </main>
      <Toaster richColors position="bottom-right" closeButton />
      <PinDialog device={device} />
    </div>
  );
}
