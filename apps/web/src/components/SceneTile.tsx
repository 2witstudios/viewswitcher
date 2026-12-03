import { orgOf } from "@viewswitcher/shared";
import { useNavigate } from "@tanstack/react-router";
import { type MouseEvent, useEffect, useState } from "react";
import { sceneUrl, useLive } from "../lib/live";
import { ownFile, useNearScreen, useTileSrc } from "../lib/tile";
import { DECK, isUprightPhone, UPRIGHT, useMedia } from "../lib/media";
import { SCENE_SANDBOX } from "../lib/scene-frame";
import { PencilIcon } from "./icons";
import { Menu, type MenuItem, MoreIcon } from "./ui";

/** Open the scene editor on `path`; `rename`: with the name ready to retype (a fresh copy). */
export function useOpenEditor(): (path: string, opts?: { rename?: boolean; replace?: boolean }) => void {
  const navigate = useNavigate();
  return (path, { rename, replace } = {}) =>
    void navigate({ to: "/$org/edit", params: { org: orgOf(path) }, search: rename ? { path, rename: true } : { path }, replace });
}

/** The 1920×1080 scene scaled to `el`'s width: 280 px on a desktop, half a phone's width.
 *  Takes the element from a callback ref, so a box that mounts later (the on-air cover once something goes on air) is observed too. */
function useCoverScale(el: HTMLElement | null) {
  useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => el.style.setProperty("--cover-scale", String(el.clientWidth / 1920)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
}

/** Upright on a phone: what's on air, large, above the scenes. Mounted only there, so the
 *  Mac, the iPad and the deck don't load and run a hidden copy of the on-air scene. */
export function OnAirHero() {
  const onAir = useLive((l) => (l.connected ? l.state?.onAir : null));
  const confirmed = useLive((l) => l.state?.program?.status === "ready");
  const src = useLive((l) => (onAir ? sceneUrl(onAir.path, l.versions, true) : null));
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  useCoverScale(box);
  const shown = isUprightPhone({ upright: useMedia(UPRIGHT), deck: useMedia(DECK) });
  if (!shown || !onAir || !src) return null;
  return (
    <section className="onair-hero" aria-label={confirmed ? "View loaded in OBS" : "Selected view"}>
      <div className={`cover${confirmed ? " live" : ""}`} ref={setBox}>
        <iframe title={onAir.label} src={src} sandbox={SCENE_SANDBOX} tabIndex={-1} />
        <span className={`badge${confirmed ? "" : " quiet"}`}>{confirmed ? "IN OBS" : "SELECTED"}</span>
      </div>
      <span className="label">{onAir.label}</span>
    </section>
  );
}

/** An album-style cover: a live, scaled render of the scene file while it's on screen. */
export function SceneTile({ label, path, live, badge, onActivate, onEdit, editChoices, menu }: {
  label: string;
  path: string;
  live?: boolean;
  badge?: string;
  /** Primary action (put on air). Without one, clicking opens the menu. */
  onActivate?: () => void;
  /** The pencil beside •••: opens the editor. */
  onEdit?: () => void;
  /** Instead of opening straight away, the pencil asks which (e.g. this stream or every stream). */
  editChoices?: MenuItem[];
  menu: MenuItem[];
}) {
  const [box, setBox] = useState<HTMLButtonElement | null>(null);
  useCoverScale(box);
  // A scene runs only while its tile is on screen or near it (a stream page on an iPad can hold
  // dozens); away from it the cover is an empty box of the same size.
  const near = useNearScreen(box);
  const wanted = useLive((l) => sceneUrl(path, l.versions, true));
  const confirmed = useLive((l) => !!live && l.connected && l.state?.program?.status === "ready");
  const own = useLive((l) => ownFile(path, l.versions));
  const src = useTileSrc(wanted, own, box, near);
  const [open, setOpen] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const openMenu = (e?: MouseEvent) => {
    e?.preventDefault();
    setOpen(true);
  };
  return (
    <div className="tile">
      <button
        type="button"
        ref={setBox}
        className={`cover${confirmed ? " live" : ""}`}
        aria-label={onActivate ? `Put ${label} on air` : `Options for ${label}`}
        onClick={onActivate ?? (() => openMenu())}
        onContextMenu={openMenu}
      >
        {near && <iframe title={label} src={src} sandbox={SCENE_SANDBOX} tabIndex={-1} />}
        {live ? <span className={`badge${confirmed ? "" : " quiet"}`}>{confirmed ? "IN OBS" : "SELECTED"}</span> : badge ? <span className="badge quiet">{badge}</span> : null}
      </button>
      <div className="tile-meta">
        <div className="names">
          <span className="label">{label}</span>
          <span className="file">{path}</span>
        </div>
        {(onEdit || editChoices) && (
          <button type="button" className="more edit" aria-label={`Edit ${label}`} aria-haspopup={editChoices ? "menu" : undefined} aria-expanded={editChoices ? choosing : undefined}
            onClick={() => (editChoices ? setChoosing(true) : onEdit?.())}>
            <PencilIcon />
          </button>
        )}
        <button type="button" className="more" aria-label={`Options for ${label}`} aria-haspopup="menu" aria-expanded={open} onClick={() => openMenu()}>
          <MoreIcon />
        </button>
      </div>
      {open && <Menu label={label} items={menu} onClose={() => setOpen(false)} />}
      {choosing && editChoices && <Menu label={`Edit ${label}`} items={editChoices} onClose={() => setChoosing(false)} />}
    </div>
  );
}
