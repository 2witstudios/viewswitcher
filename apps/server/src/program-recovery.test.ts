import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveState } from "@viewswitcher/shared";
import { fakeObs, serveFakeObs } from "./fake-obs";
import { OBSRequestError } from "./obs";
import { managedProgramUrl, programUrl } from "./obs-setup";
import { freePort, startServer } from "./test-server";

const programSource = "Test Program";
const a = "my-channel/templates/brb.html";
const b = "my-channel/templates/ending.html";

async function until(check: () => boolean | Promise<boolean>, ms = 3000) {
  const end = performance.now() + ms;
  do {
    if (await check()) return;
    await Bun.sleep(25);
  } while (performance.now() < end);
  throw new Error("Timed out waiting for program state");
}

async function fixture({ streaming, recording, unknown, wrongUrl, wrongKind, legacy, toggleRace, unknownProbe }: {
  streaming?: boolean; recording?: boolean; unknown?: boolean; wrongUrl?: boolean; wrongKind?: boolean;
  legacy?: boolean; toggleRace?: "ToggleStream" | "ToggleRecord"; unknownProbe?: boolean;
} = {}) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const library = await mkdtemp(join(tmpdir(), "vs-program-"));
  const managed = managedProgramUrl(port, programSource);
  const fake = fakeObs({
    streaming, recording,
    scenes: { ViewSwitcher: ["ViewSwitcher Ground", programSource] },
    inputs: {
      [programSource]: { kind: wrongKind ? "image_source" : "browser_source", settings: { url: wrongUrl ? origin : legacy ? programUrl(port) : managed } },
    },
  });
  const request = fake.request;
  const idleReadsStarted = Promise.withResolvers<void>();
  const releaseIdleReads = Promise.withResolvers<void>();
  let recordStatusReads = 0;
  fake.request = async <T>(type: string, data?: object): Promise<T> => {
    if (type === "GetRecordStatus") {
      recordStatusReads++;
      if (unknown) throw new OBSRequestError(type, 205);
      if (unknownProbe && recordStatusReads === 2) return {} as T;
      if (toggleRace && recordStatusReads === 2) {
        // The preflight sampled inactive outputs before the app dispatched its toggle.
        idleReadsStarted.resolve();
        await releaseIdleReads.promise;
        return { outputActive: false } as T;
      }
    }
    if (toggleRace && type === toggleRace) return { outputActive: true } as T; // the event is still queued
    return request<T>(type, data);
  };
  const obs = serveFakeObs(fake);
  const sockets = new Set<WebSocket>();
  let proc: Awaited<ReturnType<typeof startServer>> | undefined;
  const cleanup = async () => {
    releaseIdleReads.resolve();
    for (const ws of sockets) ws.close();
    if (proc) {
      proc.kill();
      await proc.exited;
    }
    obs.stop();
    await rm(library, { recursive: true, force: true });
  };
  const state = () => fetch(`${origin}/api/state`).then((r) => r.json()) as Promise<LiveState>;
  try {
    await mkdir(join(library, "my-channel/templates"), { recursive: true });
    await writeFile(join(library, "my-channel/org.json"), JSON.stringify({ name: "Test", ground: "#111111" }));
    for (const path of [a, b]) await writeFile(join(library, path), "<title>A view</title>");
    await mkdir(join(library, ".viewswitcher"));
    await writeFile(join(library, ".viewswitcher/state.json"), JSON.stringify({ onAir: { path: a, org: "my-channel", label: "A" } }));
    proc = await startServer({
      PORT: String(port), HOST: "127.0.0.1", OBS_URL: obs.url, OBS_PASSWORD: "", OBS_PROGRAM_SOURCE: programSource,
      VIEWSWITCHER_USB: "0", VIEWSWITCHER_LIBRARY: library, VIEWSWITCHER_LAN: "0", VIEWSWITCHER_PARENT_PID: "",
      VIEWSWITCHER_ORIGINS: `http://localhost:${port}`,
    }, () => state().then((s) => !!s.obsSetup));
  } catch (e) {
    await cleanup();
    throw e;
  }
  const post = (path: string, body: object = {}, headers: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, { method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return {
    state, post, cleanup,
    event: obs.event,
    managed, idleReadsStarted, releaseIdleReads,
    recordStatusReads: () => recordStatusReads,
    presses: () => fake.requests.filter((r) => r.type === "PressInputPropertiesButton").map((r) => r.data),
    changes: () => fake.requests.filter((r) => r.type === "SetInputSettings").map((r) => r.data),
    connect: async ({ userAgent = "Mozilla/5.0 OBS/32.1.0", useMarker = true } = {}) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${useMarker ? new URL(managed).search : ""}`, { headers: { origin, "user-agent": userAgent } } as unknown as string[]);
      sockets.add(ws);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = reject;
      });
      return ws;
    },
    select: async (path: string) => {
      const r = await post("/api/onair", { path, label: path });
      expect(r.ok).toBe(true);
      return ((await r.json()) as LiveState).program!.selection;
    },
    alternateOrigin: `http://localhost:${port}`,
  };
}

const rendered = (ws: WebSocket, path: string, selection: string) =>
  ws.send(JSON.stringify({ t: "program:rendered", path, selection }));
const refreshButton = { inputName: programSource, propertyName: "refreshnocache" };
const stopped = { outputActive: false, outputState: "OBS_WEBSOCKET_OUTPUT_STOPPED" };

test.concurrent("a persisted startup selection gets one refresh, and only the replacement OBS page can acknowledge it", async () => {
  const f = await fixture();
  try {
    const selection = (await f.state()).program!.selection;
    const old = await f.connect();
    const chrome = await f.connect({ userAgent: "Mozilla/5.0 Chrome/127.0.0.0" });
    const obsPreview = await f.connect({ useMarker: false });
    rendered(chrome, a, selection);
    rendered(obsPreview, a, selection);
    expect((await f.state()).program?.status).toBe("pending");
    await until(() => f.presses().length === 1, 30_000);
    expect(f.presses()).toEqual([refreshButton]);
    rendered(old, a, selection);
    await until(async () => (await f.state()).program?.status === "stale", 30_000);
    expect(f.presses()).toEqual([refreshButton]);
    expect((await f.state()).onAir).toMatchObject({ path: a, label: "A" });
    const replacement = await f.connect();
    rendered(replacement, a, selection);
    await until(async () => (await f.state()).program?.status === "ready");
  } finally {
    await f.cleanup();
  }
}, 65_000);

test.concurrent("only the latest OBS connection and selection can confirm A → B → A", async () => {
  const f = await fixture();
  try {
    const old = await f.connect();
    const first = (await f.state()).program!.selection;
    const page = await f.connect();
    rendered(page, a, first);
    await until(async () => (await f.state()).program?.status === "ready");
    const second = await f.select(b);
    const third = await f.select(a);
    expect(third).not.toBe(first);
    rendered(page, a, first);
    rendered(page, b, second);
    rendered(old, a, third);
    await Bun.sleep(100);
    expect((await f.state()).program?.status).toBe("pending");
    rendered(page, a, third);
    await until(async () => (await f.state()).program?.status === "ready");
    await Bun.sleep(26_000);
    expect(f.presses()).toEqual([]);
  } finally {
    await f.cleanup();
  }
}, 40_000);

for (const [name, options] of Object.entries({
  streaming: { streaming: true },
  recording: { recording: true },
  "unknown output status": { unknown: true },
  "wrong URL": { wrongUrl: true },
  "wrong input kind": { wrongKind: true },
})) {
  test.concurrent(`a stale page never refreshes automatically with ${name}`, async () => {
    const f = await fixture(options);
    try {
      await until(async () => (await f.state()).program?.status === "stale", 30_000);
      expect(f.presses()).toEqual([]);
      if ("streaming" in options) {
        expect((await f.post("/api/obs/program/refresh", { confirmed: true, selection: (await f.state()).program!.selection }, { origin: f.alternateOrigin })).status).toBe(403);
        expect((await f.post("/api/obs/program/refresh", { confirmed: true, selection: (await f.state()).program!.selection }, { origin: "null" })).status).toBe(403);
        expect((await f.post("/api/obs/program/refresh", { confirmed: true, selection: (await f.state()).program!.selection }, { forwarded: "for=198.51.100.10" })).status).toBe(403);
        expect((await f.post("/api/obs/program/refresh")).status).toBe(400);
        expect(f.presses()).toEqual([]);
        expect((await f.post("/api/obs/program/refresh", { confirmed: true, selection: (await f.state()).program!.selection })).status).toBe(200);
        expect(f.presses()).toEqual([refreshButton]);
        expect((await f.state()).program?.status).toBe("pending");
      }
    } finally {
      await f.cleanup();
    }
  }, 40_000);
}

test.concurrent("losing a previously confirmed page starts a fresh recovery episode", async () => {
  const f = await fixture();
  try {
    const { selection } = (await f.state()).program!;
    const page = await f.connect();
    rendered(page, a, selection);
    await until(async () => (await f.state()).program?.status === "ready");
    page.close();
    await until(async () => (await f.state()).program?.status === "pending");
    await f.connect(); // the browser comes back, but never renders the selected view
    await until(() => f.presses().length === 1, 30_000);
    expect(f.presses()).toEqual([refreshButton]);
  } finally {
    await f.cleanup();
  }
}, 40_000);

test.concurrent("a page that went stale while streaming recovers once after OBS reports stopped", async () => {
  const f = await fixture({ streaming: true });
  try {
    await until(async () => (await f.state()).program?.status === "stale", 30_000);
    expect(f.presses()).toEqual([]);
    expect((await f.post("/api/obs/stream")).ok).toBe(true); // fake OBS responds inactive and emits STOPPED
    await until(() => f.presses().length === 1);
    await until(async () => (await f.state()).program?.status === "stale", 30_000);
    f.event("StreamStateChanged", stopped);
    await Bun.sleep(150);
    expect(f.presses()).toEqual([refreshButton]);
  } finally {
    await f.cleanup();
  }
}, 65_000);

test.concurrent("an unknown idle probe waits for new OBS evidence without retrying unchanged snapshots", async () => {
  const f = await fixture({ unknownProbe: true });
  try {
    await until(() => f.recordStatusReads() >= 2, 30_000);
    await f.select(a); // same view, new label, so the state is published again
    await Bun.sleep(150);
    expect(f.presses()).toEqual([]);
    expect(f.recordStatusReads()).toBe(2);
    f.event("RecordStateChanged", stopped);
    await until(() => f.presses().length === 1);
    expect(f.recordStatusReads()).toBe(3);
  } finally {
    await f.cleanup();
  }
}, 40_000);

for (const streaming of [false, true]) {
  test.concurrent(`a working legacy URL upgrades once ${streaming ? "after manual confirmation while streaming" : "automatically while idle"}`, async () => {
    const f = await fixture({ legacy: true, streaming });
    try {
      const old = await f.connect({ useMarker: false });
      const { selection } = (await f.state()).program!;
      rendered(old, a, selection);
      if (streaming) {
        await until(async () => (await f.state()).program?.status === "stale", 30_000);
        expect(f.changes()).toEqual([]);
        expect((await f.post("/api/obs/program/refresh", { confirmed: true, selection })).status).toBe(200);
      }
      await until(() => f.changes().length === 1, 30_000);
      expect(f.changes()).toEqual([{ inputName: programSource, inputSettings: { url: f.managed } }]);
      expect(f.presses()).toEqual([]); // OBS recreates the browser when its URL changes
      await until(async () => (await f.state()).obsSetup?.programManaged === true);
      const page = await f.connect();
      rendered(page, a, selection);
      await until(async () => (await f.state()).program?.status === "ready");
    } finally {
      await f.cleanup();
    }
  }, 40_000);
}

for (const toggleRace of ["ToggleStream", "ToggleRecord"] as const) {
  test.concurrent(`${toggleRace} during the idle probes defers automatic recovery until OBS confirms stopped`, async () => {
    const f = await fixture({ toggleRace });
    try {
      await Promise.race([f.idleReadsStarted.promise, Bun.sleep(30_000).then(() => { throw new Error("No preflight output requests"); })]);
      const toggle = await f.post(toggleRace === "ToggleStream" ? "/api/obs/stream" : "/api/obs/record");
      expect(await toggle.json()).toEqual({ outputActive: true });
      f.releaseIdleReads.resolve();
      await Bun.sleep(150);
      expect(f.presses()).toEqual([]);
      expect((await f.state()).program?.status).toBe("stale");
      const event = toggleRace === "ToggleStream" ? "StreamStateChanged" : "RecordStateChanged";
      f.event(event, { outputActive: false, outputState: "OBS_WEBSOCKET_OUTPUT_STARTING" });
      await Bun.sleep(150);
      expect(f.recordStatusReads()).toBe(2);
      expect(f.presses()).toEqual([]);
      f.event(event, stopped);
      await until(() => f.presses().length === 1);
      expect(f.presses()).toEqual([refreshButton]);
    } finally {
      await f.cleanup();
    }
  }, 40_000);
}
