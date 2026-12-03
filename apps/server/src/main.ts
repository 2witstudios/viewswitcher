// ViewSwitcher server: the switcher API, the library files, live state, OBS, and the MCP server for agents.
import { watch } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import type { ServerMessage } from "@viewswitcher/shared";
import type { Server, ServerWebSocket } from "bun";
import { compiled, stdioLaunch } from "./agent-connect";
import { type BuiltinPackFiles, buildBuiltins, readBuiltins } from "./builtin-packs";
import { config } from "./config";
import { createLog } from "./log";
import { loopbackAddress } from "./gate";
import { dispatcher, type SocketData } from "./http/dispatch";
import { pairPageResponse, routes, secure } from "./http/routes";
import { pairingOrder, thisMac } from "./lan";
import { type LanListeners, lanListeners } from "./lan-listen";
import { appParent, stopsOnStdinEnd, watchParent } from "./parent-watch";
import { plainStateFolder } from "./library/contain";
import { LibraryScanner } from "./library/scanner";
import { migrateMachineState } from "./machine-state";
import { ensureLibrary } from "./library-kit";
import { createPlacer } from "./live/placement";
import { LiveStore } from "./live/store";
import { noteSeen } from "./mcp/http";
import type { McpDeps } from "./mcp/server";
import { OBSClient } from "./obs";
import { checkObsSetup, managedProgramUrl } from "./obs-setup";
import { sweepStaging } from "./packs";
import { Pairing, sha3, tokenCookie, tokenFromCookie } from "./pairing";
import { createPreviewer } from "./preview";
import { createProgramRecovery, type ProgramRecovery } from "./program-recovery";
import { viewHashes } from "./scene-edit";
import { pathScrub } from "./scrub";
import { followSettings, readSettings, widens } from "./settings";
import { createSlotOrder } from "./slot-order";
import { startUsbBridge, usbAvailable } from "./usb-bridge";

// A new library gets the agent skill, CLAUDE.md, a git repo and a first org; an existing one is left as it is.
// The state folder must be a plain folder before anything writes state or pairings into it (contain.ts).
await plainStateFolder(config.library);
const firstRun = await ensureLibrary(config.library, { kit: config.libraryKit, starter: config.starter });
// After the library exists, so it's keyed by its real path. This Mac's pairings and agent setting, outside the library (machine-state.ts); the old copies in the library go.
const machineState = config.machineState;
await mkdir(machineState, { recursive: true });
const migrated = await migrateMachineState(config.library, machineState);
if (migrated.devices) console.log("[pairing] paired phones and tablets now belong to this Mac, not the library: pair them again from Phones and Tablets");
if (migrated.settings === "dropped") console.log("[settings] the agent setting now belongs to this Mac, not the library: it's back to the default (When not live); set it again in Edit with AI if you'd changed it");
if (firstRun.copied.length || firstRun.updated.length || firstRun.org) {
  const did = [
    firstRun.copied.length && `added ${firstRun.copied.join(", ")}`,
    firstRun.updated.length && `updated ${firstRun.updated.join(", ")}`,
    firstRun.git && "git init",
    firstRun.org && `created org "${firstRun.org}"`,
  ].filter(Boolean);
  console.log(`[library] ${did.join("; ")}`);
}
const stateFile = join(config.library, ".viewswitcher", "state.json");
await sweepStaging(config.library).catch(() => {});
/** The starter kit's scene.js: a pack that ships the same one is marked "the standard scene script" on install. */
const starterScript = await readFile(join(config.starter, "templates/_shared/scene.js"), "utf8").catch(() => null);
/** The built-in template packs: loaded once, on first use, and kept (a pack that won't build is logged and left out). */
let builtinsLoad: Promise<BuiltinPackFiles[]> | null = null;
const builtins = () =>
  (builtinsLoad ??= (config.packs
    ? readBuiltins(config.packs)
    : buildBuiltins(config.starter, (id, e) =>
        console.error(`[packs] built-in template pack ${id} left out: ${e.message}`), config.shows)
  ).catch((e) => {
    console.error("[packs] built-in template packs:", (e as Error).message);
    return [];
  }));
void builtins();

// The network is reached only through the Wi-Fi setting (its own listener, which it can close); HOST may
// only move the main listener between loopback addresses.
if (!loopbackAddress(config.host) && config.host !== "localhost") {
  console.error(`[viewswitcher] HOST=${config.host} isn't a loopback address. To let phones and tablets connect, use the Wi-Fi setting (VIEWSWITCHER_LAN=1).`);
  process.exit(1);
}

// Phones and tablets: before anything else awaits, so publish() can always reach them.
/** Paired devices and the open pairing code (pairing.ts); devices.json is this Mac's (machine-state.ts), never in the library. */
const pairing = await new Pairing({ file: join(machineState, "devices.json"), ttlMs: Number(process.env.VIEWSWITCHER_PAIR_TTL_MS) || undefined }).load();
type Socket = ServerWebSocket<SocketData>;
const sockets = new Set<Socket>();
// A removed device's token stops at once: its next request is refused, and its live sockets close now.
pairing.onRemoved = (id) => {
  for (const ws of sockets) if (ws.data.remote === id) ws.close(4401, "This phone or tablet was removed");
};

/** The main listener on 127.0.0.1, from the end of startup on. */
let server: Server<Socket["data"]> | undefined;
/** The Wi-Fi listener(s), while "Let phones and tablets on this Wi-Fi connect" is on (lan-listen.ts: one per address on Windows). */
let lan: LanListeners<Server<Socket["data"]>> | null = null;
const lanOn = () => !!lan?.on;

// ---------------------------------------------------------------- live state

let recovery: ProgramRecovery | undefined;

/** Every client on 127.0.0.1 and, while it's on, the Wi-Fi listener. Safe before either exists. */
function publish(msg: ServerMessage) {
  const text = JSON.stringify(msg);
  server?.publish("all", text);
  lan?.publish("all", text);
  if (msg.t === "state") recovery?.observe();
}
const log = createLog(config.verbose);

/** Reads an org's content for the switcher and agents; its scene-title cache lives as long as the server. */
const scanner = new LibraryScanner(config.library);

const store = await LiveStore.open({
  root: config.library,
  file: stateFile,
  publish,
  log,
  initial: {
    obs: { connected: false, recording: false, streaming: false },
    obsSetup: null,
    usb: { enabled: false, attached: false, connected: false },
    agent: { onAir: (await readSettings(machineState)).agentOnAir, lastSeen: null, client: null },
    host: process.platform === "win32" ? "windows" : "mac",
  },
});
const state = store.state;
const acceptSlots = createSlotOrder();

// The web build being served. Pages (OBS's program source, the iPad, browsers) reload when it changes,
// so a rebuild reaches OBS without anyone refreshing its browser source.
const readBuild = () =>
  readFile(join(config.webDist, "index.html"), "utf8").then((html) => html.match(/\/assets\/index-[\w-]+\.js/)?.[0] ?? "", () => "");
let build = await readBuild();
setInterval(async () => {
  const next = await readBuild();
  if (next === build) return;
  build = next;
  log?.("[build] switcher rebuilt, reloading pages");
  publish({ t: "build", build });
}, 2000);

const obs = new OBSClient({
  url: config.obs.url,
  password: config.obs.password,
  log: true,
  onStatus: (s) => {
    store.update(s.connected ? { obs: s } : { obs: s, obsSetup: null });
    // A terminal output event can confirm idle without changing the published active flags.
    recovery?.observe();
  },
  onIdentified: () => {
    placer.reset();
    recheckSetup();
    void placer.replay();
  },
  onEvent: (type, data) => {
    placer.onEvent(type);
    if (SETUP_EVENTS.has(type) || (type === "InputSettingsChanged" && data.inputName === config.obs.programSource)) {
      recovery?.inputChanged();
      recheckSetup();
    }
  },
});

// OBS sources follow the slots of the scene the program page shows (live/placement.ts).
const placer = createPlacer({
  obs,
  names: config.obs,
  ground: (path) => store.groundFor(path),
  onPlaced: (warnings) => store.setPlacementWarnings(warnings),
  placed: store.placedSources,
  log,
});

// Whether OBS has the scene and sources the switcher needs, in order; the switcher shows a setup card
// until it does. Rechecked when OBS connects, after "Set up OBS", and when scenes or sources come, go
// or move in OBS.
const SETUP_EVENTS = new Set(["SceneCreated", "SceneRemoved", "SceneNameChanged", "SceneItemCreated", "SceneItemRemoved", "SceneItemListReindexed", "InputNameChanged", "InputRemoved"]);
let setupTimer: ReturnType<typeof setTimeout> | undefined;
let setupRevision = 0;
const port = () => server?.port ?? config.port;
function recheckSetup() {
  const revision = ++setupRevision;
  clearTimeout(setupTimer);
  setupTimer = setTimeout(async () => {
    const next = await checkObsSetup(obs, config.obs, port()).catch(() => null);
    if (revision !== setupRevision || !obs.status.connected) return;
    if (JSON.stringify(next) === JSON.stringify(state.obsSetup)) return;
    store.update({ obsSetup: next });
  }, 300);
}
const programRecovery = recovery = createProgramRecovery({ store, obs, inputName: config.obs.programSource, port, recheckSetup });

// ---------------------------------------------------------------- library watcher

let changed = new Set<string>();
/** This run of the server, and its library changes so far: a reconnecting client asks whether it missed any. */
const serverRun = crypto.randomUUID();
let librarySeq = 0;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
/** The last flush of library changes; each waits for the one before it. */
let flushing: Promise<void> = Promise.resolve();
// settings.json changed outside the switcher (by hand): agents follow what it says now. The guard limits
// MCP tools; anything running as this user can write this file too, so a change that lets agents do
// more is logged where a person can see it.
const settingsChanged = followSettings(machineState, (s) => {
  if (s.agentOnAir === state.agent.onAir) return;
  if (widens(state.agent.onAir, s.agentOnAir)) console.log(`[settings] settings.json changed outside the switcher: agents may now put things on air "${s.agentOnAir}" (was "${state.agent.onAir}")`);
  store.update({ agent: { ...state.agent, onAir: s.agentOnAir } });
});
watch(machineState, (_event, filename) => {
  if (!filename || filename === "settings.json") settingsChanged();
});
watch(config.library, { recursive: true }, (_event, filename) => {
  if (!filename) return;
  const rel = filename.split(sep).join("/");
  if (rel.startsWith(".git") || rel.startsWith(".viewswitcher") || rel.includes("/.") || rel.endsWith("~")) return;
  changed.add(rel);
  scanner.touched(rel);
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    const paths = [...changed];
    changed = new Set();
    scanner.forget(paths);
    // One flush at a time, in the order they fired: a slow one (its hashes read before a newer change)
    // must never publish after the flush for that change, or a client would keep the older hash.
    flushing = flushing.then(async () => {
      // The on-air record first (its file may be gone): a client that reloads on the change must not load a 404.
      await store.filesChanged(paths).catch((e) => console.error("[state]", (e as Error).message));
      // The views' hashes, so an editor sees that a change is its own save without reading it again.
      const hashes = await viewHashes(config.library, paths).catch(() => ({}));
      publish({ t: "library:changed", paths, seq: ++librarySeq, ...(Object.keys(hashes).length ? { hashes } : {}) });
    }).catch((e) => console.error("[library]", (e as Error).message)); // one bad flush must never stall the ones after it
  }, 120);
});

// ---------------------------------------------------------------- phones and tablets

/** This Mac's .local name and LAN addresses, while something can reach us over the network; null otherwise (origin.ts). */
const lanNames = () => (lanOn() ? thisMac() : null);

function remoteStatus() {
  const mac = thisMac();
  const addresses = pairingOrder(mac.addresses, mac.vpn);
  const connected = new Map<string, number>();
  for (const ws of sockets) if (ws.data.remote) connected.set(ws.data.remote, (connected.get(ws.data.remote) ?? 0) + 1);
  return {
    enabled: lanOn(),
    port: config.port,
    localName: mac.localName,
    urls: lanOn() ? [...(mac.localName ? [mac.localName] : []), ...addresses].map((h) => `http://${h}:${config.port}/`) : [],
    code: pairing.codeExpiresAt() ? { expiresAt: pairing.codeExpiresAt() } : null,
    /** The last code was cancelled by wrong guesses: someone on the network is guessing. */
    codeGuessed: pairing.codeGuessed,
    devices: pairing.list().map((d) => ({ ...d, connected: connected.get(d.id) ?? 0 })),
  };
}

function setLan(on: boolean): string | null {
  if (on && !lanOn()) {
    lan ??= lanListeners({
      host: config.lanHost,
      // Every address this computer has, VPNs' included, as 0.0.0.0 would be (Tailscale reaches it too).
      addresses: () => thisMac().addresses,
      serve: (hostname) => Bun.serve({ hostname, port: config.port, fetch: handle, websocket }),
    });
    const error = lan.start();
    if (error) {
      console.error("[wifi] couldn't listen on the network:", error);
      return `Couldn't listen on the network: ${error}`;
    }
    console.log(`[wifi] phones and tablets may connect: http://${thisMac().localName ?? config.lanHost}:${config.port}`);
  }
  if (!on && lanOn()) {
    const s = lan!;
    // Off means off: the port closes and every paired phone or tablet is cut off now, on the Wi-Fi or through
    // tailscale serve (they stay paired). Only this Mac's and the USB-C device's sockets have no remote.
    for (const ws of sockets) if (ws.data.lan || ws.data.remote) ws.close(1001, "Wi-Fi connections were turned off");
    s.stop();
    console.log("[wifi] network listener closed; 127.0.0.1 only");
  }
  return null;
}

/** The pairing endpoints the Mac app calls: from this Mac, with the secret it started the server with. */
const adminSecret = config.adminToken.length >= 32 ? sha3(config.adminToken) : null;
const isAdmin = (req: Request) => adminSecret !== null && sha3(req.headers.get("x-viewswitcher-admin") ?? "") === adminSecret; // digests, not raw secrets (pairing.ts)

// What an agent runs to connect over stdio: this executable with --mcp-stdio. In the apps' compiled
// server, import.meta.dir is inside the binary (agent-connect.ts compiled()); from source, bun runs index.ts.
/** The Mac app passes its version (MCPB wants semver; a source checkout has none). */
const extensionVersion = /^\d+\.\d+\.\d+$/.test(process.env.VIEWSWITCHER_VERSION ?? "") ? process.env.VIEWSWITCHER_VERSION! : "1.0.0";
const ownStdio = (port: number) => stdioLaunch(process.execPath, compiled(import.meta.dir) ? null : join(import.meta.dir, "index.ts"), port);

// The MCP server for agents on this Mac (mcp/). It shares the switcher's state and its way of going on air.
const mcp: McpDeps = {
  root: config.library,
  scanner,
  kit: config.libraryKit,
  port: config.port,
  state: () => state,
  goOnAir: (b, check) => store.goOnAir(b, check),
  renamed: (from, name, r) => store.renamed(from, name, r),
  outputsKnown: () => obs.outputsKnown,
  previewer: createPreviewer(obs, { obs: config.obs, port: config.port, library: config.library }),
  templateSets: builtins,
  starterScript,
};
function agentSeen(client: string | null) {
  const seen = noteSeen(state.agent, client, Date.now());
  state.agent = seen.agent;
  if (seen.publish) store.publish();
}

// ---------------------------------------------------------------- HTTP

/** Every request, on 127.0.0.1 and (while it's on) the Wi-Fi listener: one route table (http/routes.ts), one dispatcher. */
const handle = dispatcher({
  routes: routes({
    root: config.library,
    machineState,
    scanner,
    starter: config.starter,
    webDist: config.webDist,
    obsNames: config.obs,
    store,
    obs,
    programRecovery,
    placer,
    acceptSlots,
    publish,
    builtins,
    starterScript,
    pairing,
    remote: { status: remoteStatus, setLan },
    isAdmin,
    port,
    ownStdio,
    extensionVersion,
    mcp: { deps: mcp, allowedOrigins: config.allowedOrigins, onSeen: agentSeen },
    log,
  }),
  allowedOrigins: config.allowedOrigins,
  lan: lanNames,
  // One setting for everything not from this Mac or the USB-C bridge: the Wi-Fi listener and tailscale serve.
  remoteAccess: lanOn,
  onLan: (srv) => !!lan?.has(srv),
  remote: (req) => pairing.check(tokenFromCookie(req.headers.get("cookie")))?.id ?? null,
  renew: (remote, c) => {
    const token = tokenFromCookie(c.req.headers.get("cookie"));
    return token && pairing.renew(remote) ? tokenCookie(token, secure(c)) : null;
  },
  pairPage: pairPageResponse,
  scrub: pathScrub(config.library),
  log,
});

const websocket = {
  open(ws: Socket) {
    log?.("[ws] client connected");
    sockets.add(ws);
    ws.subscribe("all");
    ws.send(JSON.stringify({ t: "state", state } satisfies ServerMessage));
    ws.send(JSON.stringify({ t: "build", build } satisfies ServerMessage));
    ws.send(JSON.stringify({ t: "hello", server: serverRun, seq: librarySeq } satisfies ServerMessage));
    if (ws.data.program === 0) ws.data.program = programRecovery.connected();
  },
  message(ws: Socket, data: string | Buffer) {
    if (!ws.data.program || typeof data !== "string" || data.length > 2048) return;
    try {
      const msg = JSON.parse(data);
      if (msg?.t === "program:rendered") programRecovery.rendered(ws.data.program, msg);
    } catch {} // an invalid receipt has no effect
  },
  close(ws: Socket) {
    sockets.delete(ws);
    if (ws.data.program) programRecovery.disconnected(ws.data.program);
  },
};

server = Bun.serve({ hostname: config.host, port: config.port, fetch: handle, websocket });
obs.start();
if (config.lan) setLan(true);

console.log(`[viewswitcher] http://localhost:${server.port}  library: ${config.library}`);
console.log(`[viewswitcher] OBS program browser source → ${managedProgramUrl(server.port!, config.obs.programSource)}`);

// Quit (the Mac app sends SIGTERM) or Ctrl-C: write paired phones and tablets first, so nothing changed in the last moment is lost.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => void pairing.flush().finally(() => process.exit(0)));
}

// Started by the Mac or Windows app: exit if the app goes away without stopping us (parent-watch.ts).
const parent = appParent();
if (parent) {
  watchParent(parent, () => {
    console.log("[viewswitcher] the app that started this server is gone; stopping");
    void pairing.flush().finally(() => process.exit(0));
  });
}

// Windows has no SIGTERM: the Windows app holds a pipe on stdin and closes it to stop the server, which
// then writes paired phones and tablets first, as on SIGTERM. Opt-in, since a server started with no
// stdin at all (the Mac app's /dev/null) would read that as the end at once.
if (stopsOnStdinEnd()) {
  const stop = () => {
    console.log("[viewswitcher] the app closed stdin; stopping");
    void pairing.flush().finally(() => process.exit(0));
  };
  process.stdin.on("end", stop);
  process.stdin.on("close", stop);
  process.stdin.resume();
}

// USB-C link for the ViewSwitcher iPad app (see usb-bridge.ts).
if (process.env.VIEWSWITCHER_USB !== "0" && usbAvailable()) {
  store.update({ usb: { ...state.usb, enabled: true } });
  startUsbBridge({
    serverPort: config.port,
    onStatus: (s) => {
      store.update({ usb: { enabled: true, ...s } });
    },
  });
}
