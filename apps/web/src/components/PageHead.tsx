import { type ReactNode, useState } from "react";
import { api } from "../lib/api";
import { clientKind, inDesktopApp } from "../lib/client-kind";
import { setLibraryOpen, useLibraryOpen } from "../lib/library-sheet";
import { appLink, useLive } from "../lib/live";
import { openAgentSheet, SparkleIcon } from "./AgentSheet";
import { PencilIcon } from "./icons";
import { useOpenEditor } from "./SceneTile";
import { SetupCard } from "./SetupCard";
import { attempt } from "./ui";

export function PageHead({ crumb, title }: { crumb: ReactNode; title: string }) {
  const connected = useLive((l) => l.connected);
  const obs = useLive((l) => l.state?.obs);
  const onAir = useLive((l) => l.state?.onAir);
  const programReady = useLive((l) => l.state?.program?.status === "ready");
  const usb = useLive((l) => l.state?.usb);
  const openEditor = useOpenEditor();
  const libraryOpen = useLibraryOpen();
  return (
    <>
      <header className="page-head">
        <div className="titles">
          <span className="crumb">{crumb}</span>
          <h1 className="title">{title}</h1>
          {/* On a phone the title is the stream picker: it opens the library. */}
          <button type="button" className="stream-pick" aria-expanded={libraryOpen} aria-controls="side-body" onClick={() => setLibraryOpen(!libraryOpen)}>
            <span className="crumb">{crumb}</span>
            <span className="title">{title}<ChevronIcon /></span>
          </button>
        </div>
        <div className="livebar">
          <span className={`pill${onAir && connected && programReady ? "" : " off"}`}>
            <span className="dot" />
            {connected ? (onAir ? `${programReady ? "Loaded in OBS" : "Selected"}: ${onAir.label}` : "No view selected") : "Reconnecting…"}
          </span>
          <button type="button" className="out-btn ai-btn" onClick={openAgentSheet}>
            <SparkleIcon />EDIT WITH AI
          </button>
          {onAir && connected && (
            <button type="button" className="out-btn edit-onair" aria-label={`Edit selected view, ${onAir.label}`} onClick={() => openEditor(onAir.path)}>
              <PencilIcon />EDIT
            </button>
          )}
          <button type="button" className={`out-btn${obs?.recording ? " on" : ""}`} disabled={!obs?.connected} aria-pressed={!!obs?.recording}
            onClick={() => attempt(api.toggleRecord)}>
            <span className="dot" />REC
          </button>
          <button type="button" className={`out-btn${obs?.streaming ? " on" : ""}`} disabled={!obs?.connected} aria-pressed={!!obs?.streaming}
            onClick={() => (obs?.streaming || confirm("Start streaming?")) && attempt(api.toggleStream)}>
            <span className="dot" />{obs?.streaming ? "LIVE" : "GO LIVE"}
          </button>
          {appLink && <span className="pill link" title={appLink === "USB" ? "USB-C" : "Network"}>{appLink}</span>}
          {!obs?.connected && (
            <span className="pill off" title={obs?.auth ? "OBS's WebSocket server: Tools → WebSocket Server Settings" : "Enable OBS's WebSocket server"}>
              <span className="dot" />{obs?.auth === "missing" ? "OBS needs a password" : obs?.auth === "wrong" ? "OBS refused the password" : "OBS offline"}
            </span>
          )}
          {!appLink && usb?.attached && (
            // Named for the device plugged in (iPhone or iPad); an unknown one reads as before.
            <span className={`pill link${usb.connected ? "" : " off"}`} title={usb.connected ? "USB-C" : `Open ViewSwitcher on the ${usb.device ?? "iPad"}`}>
              {(usb.device ?? "iPad").toUpperCase()} · {usb.connected ? "USB" : "OPEN APP"}
            </span>
          )}
        </div>
      </header>
      <ProgramStatus />
      <Warnings />
      <SetupCard />
    </>
  );
}

const hostApp = typeof navigator !== "undefined" && inDesktopApp(clientKind(navigator.userAgent));

function ProgramStatus() {
  const program = useLive((l) => l.connected && l.state?.obs.connected ? l.state.program : undefined);
  const canRefresh = useLive((l) => !!l.state?.obsSetup?.program);
  const [refreshing, setRefreshing] = useState(false);
  if (!program || (program.status === "ready" && !refreshing)) return null;

  const refresh = async () => {
    if (!confirm("Refresh the OBS program browser? The overlay may briefly go blank on stream or in the recording.")) return;
    setRefreshing(true);
    try {
      await attempt(() => api.refreshProgram(program.selection));
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <div className="program-status">
      <span role="status">
        {refreshing ? "Refreshing the OBS program browser…" : program.status === "stale" ?
          "The OBS program browser has not confirmed the selected view." : "Waiting for the selected view to load in OBS…"}
      </span>
      {hostApp && canRefresh &&
        <button type="button" className="btn" disabled={refreshing || program.status !== "stale"} onClick={refresh}>Refresh OBS program</button>}
    </div>
  );
}

/** Its own component: placement warnings come and go while a box is dragged, and only this needs them. */
function Warnings() {
  const warnings = useLive((l) => l.state?.warnings);
  if (!warnings?.length) return null;
  return (
    <div className="warnings" role="alert">
      {warnings.map((w) => <span key={w}>{w}</span>)}
    </div>
  );
}

const ChevronIcon = () => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg>
);
