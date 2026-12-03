// The OBS browser source (1920×1080). Shows the on-air scene and tells the server where its source slots are.
//
// The switching itself is lib/program-loop.ts: one serialized loop that always ends on the latest
// request and drops superseded ones mid-load. This page gives it the frames: two scene frames it swaps
// between, and the transition frame over the org's ground color. The scene editor's live edits
// apply to the on-air frame in place.
//
// Scenes run in sandboxed frames with an opaque origin: this page can't reach into them, and their
// scripts can't reach the switcher. Where the slots are, the transition's hold and live edits go
// through the bridge the server adds to each scene (apps/server/src/scene-bridge.ts).
import { editKind } from "@viewswitcher/shared";
import type { Slot } from "@viewswitcher/shared";
import { createFileRoute } from "@tanstack/react-router";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { freshUrl, shouldBackstop } from "../lib/backstop";
import { createProgramLoop, type FrameIndex, type Job } from "../lib/program-loop";
import { cleanSlots, type FrameState, frameState, SCENE_SANDBOX } from "../lib/scene-frame";
import { onLiveEdit, reportProgramRendered, sceneUrl, useLive } from "../lib/live";

// Report errors to the server log: the OBS browser has no devtools by default.
const report = (data: object) => fetch("/api/log", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ where: "program", ...data }) }).catch(() => {});
if (typeof window !== "undefined") {
  addEventListener("error", (e) => report({ error: e.message, at: `${e.filename}:${e.lineno}` }));
  addEventListener("unhandledrejection", (e) => report({ error: String(e.reason) }));
}

const WIPE_HOLD = 90; // a transition page can ask for longer: <meta name="viewswitcher:hold" content="600">
const LOAD_TIMEOUT = 6000;
/** A live edit that's neither saved nor refreshed this long (the editor went away) is dropped: the frame reloads. */
const LIVE_EDIT_BACKSTOP_MS = 5000;

// Slot reports are numbered per page, so the server applies them in the order they were made (live
// drag reports go out every 33 ms and can swap on the way).
const slotPage = Math.random().toString(36).slice(2);
let slotSeq = 0;
const slotOrder = () => ({ page: slotPage, seq: ++slotSeq });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** How long to wait for a scene's bridge to answer (a scene without one reports no slots). */
const ASK_MS = 1000;
let asked = 0;
const waiting = new Map<number, { win: Window; done: (s: FrameState | null) => void }>();
if (typeof window !== "undefined") {
  addEventListener("message", (e) => {
    const s = frameState(e.data);
    const w = s && waiting.get(s.id);
    // Only the frame that was asked can answer.
    if (!s || !w || e.source !== w.win) return;
    waiting.delete(s.id);
    w.done(s);
  });
}
/** Ask a scene frame for its slots, version and hold. */
function ask(frame: HTMLIFrameElement | null): Promise<FrameState | null> {
  const win = frame?.contentWindow;
  if (!win) return Promise.resolve(null);
  const id = ++asked;
  return new Promise((resolve) => {
    const done = (s: FrameState | null) => {
      waiting.delete(id);
      resolve(s);
    };
    waiting.set(id, { win, done });
    setTimeout(() => done(null), ASK_MS);
    win.postMessage({ viewswitcher: "frame:hello", id }, "*");
  });
}

export const Route = createFileRoute("/program")({
  component: function Program() {
    // Only what's on air and its files' versions: not the warnings, OBS or the agent, and not other files.
    const onAir = useLive((l) => l.state?.onAir ?? null);
    const selection = useLive((l) => l.state?.program?.selection);
    const managed = useLive((l) => l.state?.obsSetup?.programManaged === true);
    const connected = useLive((l) => l.connected);
    // Scenes load with data-vs element ids (?edit) so the editor's live edits can find their element.
    // A scene whose file was deleted on air isn't loaded again: the frame keeps the version it has,
    // where a reload would put the server's 404 on stream.
    const target = useLive((l) => (onAir && !onAir.missing ? sceneUrl(onAir.path, l.versions, false, true, true) : null));

    const [frames, setFrames] = useState<[string | null, string | null]>([null, null]);
    const [front, setFront] = useState(0);
    const [wipe, setWipe] = useState(false);
    const [rendered, setRendered] = useState<Job | null>(null);
    const [transitionSrc, setTransitionSrc] = useState<string | null>(null);
    const transitionRef = useRef<HTMLIFrameElement>(null);
    const transitionLoaded = useRef<string | null>(null); // transition URL in the frame (without &load)
    // The transition of the scene going on air (read by the loop, so an edit applies from the next switch).
    const wantedTransition = useRef<string | null>(null);
    const transition = useLive((l) => (onAir?.transition ? sceneUrl(onAir.transition, l.versions, false, false, true) : null));
    wantedTransition.current = transition;
    const [scale, setScale] = useState(1);
    const refs = [useRef<HTMLIFrameElement>(null), useRef<HTMLIFrameElement>(null)];

    const seq = useRef(0);
    const waiters = useRef<Map<string, () => void>>(new Map()); // frame src → resolve on load
    const backstop = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const transitionHold = useRef<number>(WIPE_HOLD);

    useEffect(() => {
      const fit = () => setScale(Math.min(innerWidth / 1920, innerHeight / 1080));
      fit();
      addEventListener("resize", fit);
      return () => removeEventListener("resize", fit);
    }, []);

    /** Give a frame `url` via `put` and wait for it to load (or time out). */
    const load = (url: string, put: (src: string) => void) =>
      new Promise<void>((resolve) => {
        const src = `${url}&load=${++seq.current}`;
        const done = () => {
          clearTimeout(timeout);
          waiters.current.delete(src);
          resolve();
        };
        const timeout = setTimeout(done, LOAD_TIMEOUT);
        waiters.current.set(src, done);
        put(src);
      });
    const setFrame = (i: FrameIndex, src: string | null) => setFrames((f) => (f[i] === src ? f : i === 0 ? [src, f[1]] : [f[0], src]));

    /** Make sure the transition frame holds the wanted transition (null: no transition page, just the ground color). */
    const loadTransition = async () => {
      const url = wantedTransition.current;
      if (url === transitionLoaded.current) return;
      transitionLoaded.current = url;
      transitionHold.current = WIPE_HOLD;
      if (url) {
        await load(url, setTransitionSrc);
        const ms = Number((await ask(transitionRef.current))?.hold ?? NaN);
        transitionHold.current = Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 5000) : WIPE_HOLD;
      } else setTransitionSrc(null);
    };

    const onLoad = (frame: HTMLIFrameElement | null) => {
      const src = frame?.getAttribute("src");
      if (src) waiters.current.get(src)?.();
    };

    const loop = useRef<ReturnType<typeof createProgramLoop> | null>(null);
    loop.current ??= createProgramLoop({
      load: (i, url) => load(url, (src) => setFrame(i, src)),
      loadTransition,
      ask: (i) => ask(refs[i]!.current),
      reportSlots: (path, slots) => api.reportSlots({ path, slots, ...slotOrder() }),
      show: (i) => setFront(i),
      rendered: setRendered,
      unload: (i) => setFrame(i, null),
      wipe: (on) => {
        // Tell the transition page to play (it can animate on the "play" class; see scene.js).
        if (on) transitionRef.current?.contentWindow?.postMessage({ viewswitcher: "transition" }, "*");
        setWipe(on);
      },
      hold: () => transitionHold.current,
      sleep,
      later: (ms, fn) => void setTimeout(fn, ms),
      log: report,
    });
    const program = loop.current;

    useEffect(() => {
      // Wait for React to commit the visible frame. A placement request by itself is sent
      // underneath the transition, and reconnecting sockets need a fresh receipt.
      if (connected && managed && !wipe && rendered?.selection && rendered.selection === selection && program.shown() === rendered && front === program.front()) {
        reportProgramRendered(rendered.path, rendered.selection);
      }
    }, [connected, front, managed, program, rendered, selection, wipe]);

    // Live edits from the scene editor: change the on-air frame's DOM (never the file), only when the
    // edit was made against the version this frame shows. When a moved element is or holds a camera
    // box, report the slots again (at most ~30 times a second) so OBS follows it. If live edits stop
    // without a save (the editor went away mid-drag), reload the frame so the stream matches the file.
    useEffect(() => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let slotsToReport: { path: string; slots: Slot[] } | null = null;
      // Newest live edit seq applied, per editor and element, for the version on screen (reset with it).
      const latest = new Map<string, number>();
      let latestFor = "";
      let sent = 0;
      const off = onLiveEdit((path, hash, edit, order) => {
        const job = program.shown();
        if (!job || path !== job.path) return;
        const win = refs[program.front()]!.current?.contentWindow;
        if (!win) return;
        const version = program.frontVersion();
        if (version !== latestFor) {
          latest.clear();
          latestFor = version ?? "";
        }
        // A live edit for another version of the file would name the wrong elements: the bridge ignores it too.
        if (!version || hash !== version) return;
        // Live edits are separate requests and can arrive out of order: never step back to an older one.
        const kind = editKind(edit);
        const key = `${order.session}:${edit.id}:${kind === "text" ? "t" : kind === "src" ? "s" : "p"}`;
        if (order.seq <= (latest.get(key) ?? -1)) return;
        latest.set(key, order.seq);
        win.postMessage({ viewswitcher: "frame:liveEdit", id: ++sent, hash, edit }, "*");
        clearTimeout(backstop.current);
        backstop.current = setTimeout(() => {
          // Not if a saved version replaced it, or the operator asked for another scene meanwhile.
          if (!shouldBackstop(program.shown(), program.desired(), job)) return;
          program.request({ ...job, url: freshUrl(job.url, ++seq.current) });
        }, LIVE_EDIT_BACKSTOP_MS);
      });
      // The bridge answers each live edit; when it moved a camera box, report the slots again (at most
      // ~30 times a second) so OBS follows it.
      const onApplied = (e: MessageEvent) => {
        const d = e.data as { viewswitcher?: string; slotMoved?: boolean; slots?: unknown } | null;
        if (d?.viewswitcher !== "frame:applied" || !d.slotMoved) return;
        const front = refs[program.front()]!.current;
        const path = program.shown()?.path;
        if (!front || e.source !== front.contentWindow || !path) return;
        slotsToReport = { path, slots: cleanSlots(d.slots) };
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          const r = slotsToReport;
          slotsToReport = null;
          // Still the scene on screen: a saved version may have swapped in during these 33 ms.
          if (r && program.shown()?.path === r.path) api.reportSlots({ path: r.path, slots: r.slots, ...slotOrder() }).catch(() => {});
        }, 33);
      };
      addEventListener("message", onApplied);
      return () => {
        off();
        removeEventListener("message", onApplied);
        clearTimeout(backstop.current);
      };
    }, []);

    useEffect(() => {
      if (!target || !onAir) return;
      const desired = program.desired();
      if (desired?.url === target && desired.selection === selection) return;
      program.request({ url: target, path: onAir.path, from: onAir.renamedFrom, selection });
    }, [target, selection]);

    return (
      <div className="program">
        <div className="program-stage" style={{ transform: `scale(${scale})` }}>
          {frames.map((src, i) =>
            src ? (
              <iframe key={src} ref={refs[i]} title={`Program ${i}`} src={src} sandbox={SCENE_SANDBOX} onLoad={(e) => onLoad(e.currentTarget)}
                style={{ visibility: i === front ? "visible" : "hidden" }} />
            ) : null,
          )}
          {/* Transition: the scene's transition page (project's, else the org's), over the org's ground color. */}
          <div className={`wipe${wipe ? " on" : ""}`} aria-hidden="true" style={{ "--ground": onAir?.ground } as CSSProperties}>
            {transitionSrc && <iframe ref={transitionRef} title="Transition" src={transitionSrc} sandbox={SCENE_SANDBOX} tabIndex={-1} onLoad={() => onLoad(transitionRef.current)} />}
          </div>
        </div>
      </div>
    );
  },
});
