// OBS's control connection and its browser render independently. Only a receipt from the
// latest local OBS browser connection for this selection confirms the program page rendered it.
import { HttpError } from "./http/dispatch";
import type { LiveStore } from "./live/store";
import type { OBSClient } from "./obs";
import { checkProgramInput, managedProgramUrl } from "./obs-setup";

// The program can load a transition and a view, ask their bridges, place sources and hold the
// transition before it shows the view. This also covers the tail of a switch already in progress.
const PROGRAM_GRACE_MS = 25_000;
const STATUS_TIMEOUT_MS = 2500;

export function createProgramRecovery({ store, obs, inputName, port, recheckSetup }: {
  store: LiveStore; obs: OBSClient; inputName: string; port: () => number; recheckSetup: () => void;
}) {
  const { state } = store;
  let selection: string | undefined;
  let latestConnection = 0;
  let minimumConnection = 1;
  let readyConnection = 0;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let refreshSent = false;
  let probedOutputRevision: number | undefined;
  let refreshing = false;
  let inputRevision = 0;

  function clearWait() {
    clearTimeout(waiting);
    waiting = undefined;
  }

  async function refresh(expected: string, manual: boolean) {
    if (refreshing) throw new HttpError(409, "An OBS program refresh is already in progress.");
    if (!obs.status.connected) throw new HttpError(503, "OBS is disconnected.");
    const needsRefresh = () => state.program?.selection === expected &&
      (manual ? state.program.status !== "ready" : state.program.status === "stale");
    if (!needsRefresh()) throw new HttpError(409, "The OBS program or the selected view changed. Check the program status and try again.");
    refreshing = true;
    try {
      const inputBefore = inputRevision;
      const mode = await checkProgramInput(obs, inputName, port());
      if (!mode) throw new HttpError(409, "The configured OBS program browser does not point to this ViewSwitcher server.");
      if (!manual) {
        if (!obs.outputsIdle || !needsRefresh()) return;
        const outputBefore = obs.outputRevision;
        probedOutputRevision = outputBefore;
        const opts = { timeoutMs: STATUS_TIMEOUT_MS };
        const [stream, record] = await Promise.all([
          obs.request("GetStreamStatus", undefined, opts),
          obs.request("GetRecordStatus", undefined, opts),
        ]);
        if (stream.outputActive !== false || stream.outputReconnecting !== false || record.outputActive !== false ||
            obs.outputRevision !== outputBefore || !obs.outputsIdle || !needsRefresh()) return;
      }
      if (inputBefore !== inputRevision || !needsRefresh() || !obs.status.connected) {
        throw new HttpError(409, "The OBS program changed before it could refresh.");
      }

      // The old document can be in flight while OBS handles the button. Only the reloaded page
      // can confirm recovery, even if the old one finally reported this same view.
      minimumConnection = latestConnection + 1;
      refreshSent = true;
      clearWait();
      // Updating a legacy URL already recreates OBS's browser. A second refresh could blank it again.
      const pressed = mode === "legacy" ?
        obs.request("SetInputSettings", { inputName, inputSettings: { url: managedProgramUrl(port(), inputName) } }) :
        obs.request("PressInputPropertiesButton", { inputName, propertyName: "refreshnocache" });
      store.setProgramStatus("pending");
      observe(); // pending may already have been published for a manual refresh
      await pressed;
      if (mode === "legacy") recheckSetup();
    } finally {
      refreshing = false;
      observe(); // a different selection can go stale while an operator request is in flight
    }
  }

  function observe() {
    const program = state.program;
    if (selection !== program?.selection) {
      clearWait();
      selection = program?.selection;
      refreshSent = false;
      probedOutputRevision = undefined;
      readyConnection = 0;
    }
    if (program?.status === "ready" && state.obsSetup && !state.obsSetup.programManaged) {
      readyConnection = 0;
      store.setProgramStatus("pending");
      return;
    }
    if (!program || program.status === "ready" || !obs.status.connected) {
      clearWait();
      return;
    }
    if (program.status === "pending" && !waiting) {
      waiting = setTimeout(() => {
        waiting = undefined;
        store.setProgramStatus("stale");
      }, PROGRAM_GRACE_MS);
    }
    if (program.status === "stale" && state.obsSetup?.program && !refreshing && !refreshSent &&
        obs.outputsIdle && probedOutputRevision !== obs.outputRevision) {
      // A failed or invalidated probe may try again when OBS supplies new idle evidence.
      // Re-observing the same snapshot (including in refresh's finally) must not start another probe.
      probedOutputRevision = obs.outputRevision;
      void refresh(program.selection, false).catch((e) => console.warn("[obs] program refresh failed:", (e as Error).message));
    }
  }

  return {
    observe,
    inputChanged: () => { inputRevision++; },
    connected() {
      const connection = ++latestConnection;
      if (readyConnection) store.setProgramStatus("pending");
      readyConnection = 0;
      return connection;
    },
    disconnected(connection: number) {
      if (connection !== readyConnection) return;
      readyConnection = 0;
      store.setProgramStatus("pending");
    },
    rendered(connection: number, message: { selection?: unknown; path?: unknown }) {
      if (connection < minimumConnection || connection !== latestConnection || !state.obsSetup?.programManaged) return;
      if (!state.program || message.selection !== state.program.selection || message.path !== state.onAir?.path) return;
      readyConnection = connection;
      refreshSent = false;
      probedOutputRevision = undefined;
      store.setProgramStatus("ready");
    },
    async manual(expected: unknown) {
      if (typeof expected !== "string") throw new HttpError(400, "Choose the program view to refresh.");
      await refresh(expected, true);
    },
  };
}

export type ProgramRecovery = ReturnType<typeof createProgramRecovery>;
