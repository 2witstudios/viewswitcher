// OBS setup: the "ViewSwitcher" scene with the ground color at the bottom, the program browser
// source on top, and the sources views place (Camera, Screen…) in between; then OBS switches to it. Run from the switcher's
// "Set up OBS" (POST /api/obs/setup) or `bun run obs:setup`. Safe to run again (e.g. after adding
// sources, to put the browser source back on top). Renames the old Daisy-era scene and sources if
// it finds them, so sources placed in them carry over. It also makes the preview scene that renders
// scenes for agents (preview.ts), which is never switched to.
import type { ObsSetup } from "@viewswitcher/shared";
import { OBSRequestError } from "./obs";

/** What setup needs from an obs-websocket client (OBSClient, or a fake in tests). */
export type ObsRequester = { request<T = any>(requestType: string, requestData?: object): Promise<T> };

export type SetupNames = {
  /** The one OBS scene ViewSwitcher drives ("ViewSwitcher"). */
  obsScene: string;
  programSource: string;
  groundSource: string;
  sources: string[];
} & PreviewNames;

export type PreviewNames = { previewScene: string; previewSource: string };

export type SetupReport = {
  /** One line per thing done, for the CLI and the switcher. */
  log: string[];
  /** Sources to add to the OBS scene by hand (names must match exactly). */
  missing: string[];
  /** Whether OBS was switched to the scene (never while it's streaming or recording). */
  switched: boolean;
  /** What didn't work but doesn't stop the switcher: the preview scene (previews make it again when they need it). */
  warnings: string[];
};

export type SetupOptions = {
  /** Switch OBS's program to the scene. Pass false while OBS is live: setup must never cut the stream. */
  switchProgram?: boolean;
};

const LEGACY = { scene: "Daisy Live", program: "Daisy Program", ground: "Daisy Ground" };

// 127.0.0.1, not localhost: OBS's browser may resolve localhost to IPv6 (::1), which the server doesn't listen on.
export const programUrl = (port: number) => `http://127.0.0.1:${port}/program`;

/** Only the configured input gets this URL. The plain /program URL remains a preview. */
export const managedProgramUrl = (port: number, inputName: string) =>
  `${programUrl(port)}?${new URLSearchParams({ source: inputName })}`;

type ProgramInput = { inputKind?: string; inputSettings?: { url?: string; is_local_file?: boolean } };
const readProgramInput = (obs: ObsRequester, inputName: string) =>
  obs.request<ProgramInput>("GetInputSettings", { inputName });

function programInputMode({ inputKind, inputSettings }: ProgramInput, inputName: string, port: number) {
  if (inputKind !== "browser_source" || !inputSettings || inputSettings.is_local_file === true) return null;
  if (inputSettings.url === managedProgramUrl(port, inputName)) return "managed";
  return inputSettings.url === programUrl(port) ? "legacy" : null;
}

export async function checkProgramInput(obs: ObsRequester, inputName: string, port: number) {
  return programInputMode(await readProgramInput(obs, inputName), inputName, port);
}

export async function setupObs(obs: ObsRequester, names: SetupNames, port: number, { switchProgram = true }: SetupOptions = {}): Promise<SetupReport> {
  const { obsScene, programSource, groundSource, sources } = names;
  const url = managedProgramUrl(port, programSource);
  const log: string[] = [];

  const rename = async (request: string, from: string, to: string, key: string, newKey: string) => {
    try {
      await obs.request(request, { [key]: from, [newKey]: to });
      log.push(`Renamed "${from}" → "${to}".`);
    } catch {} // not there, or the new name is already taken
  };
  await rename("SetSceneName", LEGACY.scene, obsScene, "sceneName", "newSceneName");
  await rename("SetInputName", LEGACY.program, programSource, "inputName", "newInputName");
  await rename("SetInputName", LEGACY.ground, groundSource, "inputName", "newInputName");

  try {
    await obs.request("CreateScene", { sceneName: obsScene });
    log.push(`Created scene "${obsScene}".`);
  } catch (e) {
    if (!(e instanceof OBSRequestError && e.code === 601)) throw e; // 601 = already exists
  }

  /**
   * The input's item in the scene: made if there's none, or (an input of that name left outside the
   * scene) added to it. `update` is what setup sets on an input that was already there.
   */
  const ensure = async (input: { inputName: string; inputKind: string; inputSettings: object }, update: object, what: string) => {
    let id = await itemIn(obs, obsScene, input.inputName);
    if (id === null) {
      const added = await addToScene(obs, obsScene, input);
      log.push(added.created ? `Created ${what}.` : `Added ${what} to "${obsScene}".`);
      if (added.created) return added.sceneItemId; // made with the settings it needs
      id = added.sceneItemId;
    }
    await obs.request("SetInputSettings", { inputName: input.inputName, inputSettings: update });
    return id;
  };

  const settings = { url, is_local_file: false, width: 1920, height: 1080, fps_custom: false, reroute_audio: false, shutdown: false };
  const existing = await readProgramInput(obs, programSource).catch((e) => {
    if (e instanceof OBSRequestError && e.code === 600) return null;
    throw e;
  });
  if (existing && existing.inputKind !== "browser_source") throw new Error(`"${programSource}" is already in use by an OBS input that isn't a browser source.`);
  // Recovery migrates a working legacy URL only after OBS confirms idle or a person confirms a refresh.
  const update = existing && programInputMode(existing, programSource, port) === "legacy" ? { ...settings, url: programUrl(port) } : settings;
  const itemId = await ensure({ inputName: programSource, inputKind: "browser_source", inputSettings: settings }, update, `browser source "${programSource}" → ${url}`);

  // The ground color every scene sits on (scenes are transparent). The server recolors it to the
  // on-air org's ground (org.json) whenever a scene from another org goes on air, so an existing
  // ground keeps its color.
  const ground = { color: 0xff130f0e /* #0e0f13, the default ground */, width: 1920, height: 1080 };
  const groundId = await ensure({ inputName: groundSource, inputKind: "color_source_v3", inputSettings: ground }, { width: ground.width, height: ground.height }, `color source "${groundSource}"`);

  // Ground at the bottom, program browser source on top, the placed sources in between.
  const { sceneItems } = await obs.request<{ sceneItems: { sourceName: string }[] }>("GetSceneItemList", { sceneName: obsScene });
  await obs.request("SetSceneItemIndex", { sceneName: obsScene, sceneItemId: groundId, sceneItemIndex: 0 });
  await obs.request("SetSceneItemIndex", { sceneName: obsScene, sceneItemId: itemId, sceneItemIndex: sceneItems.length - 1 });
  if (switchProgram) {
    await obs.request("SetCurrentProgramScene", { sceneName: obsScene });
    log.push(`OBS is on "${obsScene}" with "${programSource}" on top.`);
  } else {
    log.push(`"${obsScene}" is ready with "${programSource}" on top. OBS is live, so it stays on its current scene: switch to "${obsScene}" in OBS when you're ready.`);
  }

  // The switcher is set up by now. The preview scene is for agents' previews only, and they make it
  // when they need it, so a failure here is a warning, never a failed setup.
  const warnings: string[] = [];
  try {
    log.push(...(await ensurePreview(obs, names)));
  } catch (e) {
    const why = `Couldn't make the "${names.previewScene}" scene for previews (${(e as Error).message}). Agents' previews will try again.`;
    console.error(`[obs] ${why}`);
    warnings.push(why);
  }

  const present = new Set(sceneItems.map((i) => i.sourceName));
  return { log, missing: sources.filter((d) => !present.has(d)), switched: switchProgram, warnings };
}

// The preview browser source lives in a scene of its own that is never the program, so nothing it
// shows reaches the stream. shutdown: false keeps the browser warm between previews (each preview
// points it back at about:blank when it's done, so the last scene's video doesn't keep playing); its audio is
// routed into OBS (reroute_audio) and muted there, so a scene's video or sound never plays out of
// the Mac's speakers, where a desktop-audio capture would put it on stream.
const previewSettings = { width: 1920, height: 1080, fps_custom: false, reroute_audio: true, shutdown: false, restart_when_active: false };

/**
 * Make sure the preview scene and its browser source exist (creating whichever is missing), with the
 * preview settings and muted; with `url`, point the source at it. Never touches the program scene.
 * Returns a line for each thing created.
 */
export async function ensurePreview(obs: ObsRequester, { previewScene, previewSource }: PreviewNames, url?: string): Promise<string[]> {
  const log: string[] = [];
  if ((await itemIn(obs, previewScene, previewSource)) === null) {
    if (!(await exists(() => obs.request("CreateScene", { sceneName: previewScene })))) log.push(`Created scene "${previewScene}" for previews.`);
    const input = { inputName: previewSource, inputKind: "browser_source", inputSettings: { ...previewSettings, url: url ?? "about:blank" } };
    if ((await addToScene(obs, previewScene, input)).created) log.push(`Created browser source "${previewSource}" for previews.`);
  }
  await obs.request("SetInputSettings", { inputName: previewSource, inputSettings: url ? { ...previewSettings, url } : previewSettings });
  await obs.request("SetInputMute", { inputName: previewSource, inputMuted: true });
  return log;
}

/** Whether `create` failed only because what it makes already exists (OBS's 601). */
async function exists(create: () => Promise<unknown>): Promise<boolean> {
  try {
    await create();
    return false;
  } catch (e) {
    if (e instanceof OBSRequestError && e.code === 601) return true;
    throw e;
  }
}

/** The id of `sourceName`'s item in `sceneName`, or null when the scene doesn't have one. */
const itemIn = (obs: ObsRequester, sceneName: string, sourceName: string) =>
  obs.request<{ sceneItemId: number }>("GetSceneItemId", { sceneName, sourceName }).then((r) => r.sceneItemId, () => null);

/**
 * Put an input in `sceneName`: a new one, or, when an input of that name already exists elsewhere (it
 * survived its scene, or was moved out of it; input names are unique in OBS), that one. `created`
 * says which.
 */
async function addToScene(obs: ObsRequester, sceneName: string, input: { inputName: string; inputKind: string; inputSettings: object }) {
  let sceneItemId = 0;
  const there = await exists(async () => {
    ({ sceneItemId } = await obs.request<{ sceneItemId: number }>("CreateInput", { sceneName, ...input, sceneItemEnabled: true }));
  });
  if (there) ({ sceneItemId } = await obs.request<{ sceneItemId: number }>("CreateSceneItem", { sceneName, sourceName: input.inputName, sceneItemEnabled: true }));
  return { sceneItemId, created: !there };
}

/**
 * Whether OBS has what the switcher needs: the scene, both of its own sources (the program pointing here), and the sources views place.
 * The preview scene isn't part of it: previews create it when they need it, so it never holds up setup.
 */
export async function checkObsSetup(obs: ObsRequester, names: SetupNames, port: number): Promise<ObsSetup> {
  const { scenes } = await obs.request<{ scenes: { sceneName: string }[] }>("GetSceneList");
  if (!scenes.some((s) => s.sceneName === names.obsScene)) return { scene: false, program: false, ground: false, ordered: false, missingDevices: names.sources };
  // Bottom first, as OBS lists them.
  const { sceneItems } = await obs.request<{ sceneItems: { sourceName: string }[] }>("GetSceneItemList", { sceneName: names.obsScene });
  const present = new Set(sceneItems.map((i) => i.sourceName));
  const ordered = sceneItems[0]?.sourceName === names.groundSource && sceneItems.at(-1)?.sourceName === names.programSource;
  const mode = present.has(names.programSource) ? await checkProgramInput(obs, names.programSource, port) : null;
  return { scene: true, program: mode !== null, programManaged: mode === "managed", ground: present.has(names.groundSource), ordered, missingDevices: names.sources.filter((d) => !present.has(d)) };
}

if (import.meta.main) {
  const { config } = await import("./config");
  const { OBSClient } = await import("./obs");
  const obs = new OBSClient({ url: config.obs.url, password: config.obs.password }).start();
  try {
    await obs.ready();
    const { log, missing, warnings } = await setupObs(obs, config.obs, config.port);
    for (const line of log) console.log(line);
    for (const line of warnings) console.log(`Warning: ${line}`);
    if (missing.length) {
      console.log(`\nAdd these sources to "${config.obs.obsScene}" (names must match exactly), then run this again:`);
      for (const d of missing) console.log(`  • ${d}`);
    } else {
      console.log(`Sources found: ${config.obs.sources.join(", ")}.`);
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  } finally {
    obs.stop();
  }
}
