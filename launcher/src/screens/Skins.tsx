// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createResource, createEffect, onCleanup, onMount, Show, For } from "solid-js";
import { account, refetchAccount, showToast, activeSkinUrl, setActiveSkinUrl, activeCape, setActiveCape, refreshActiveCape, getDummySkinDataUrl, activeOfflineSkin, setActiveOfflineSkin, offlineDummyVariant, setOfflineDummyVariant, setDockHidden, setActiveScreen } from "../App";
import {
  getSkinProfile,
  uploadSkin,
  resetSkin,
  equipCape,
  unequipCape,
  listLocalSkins,
  addLocalSkin,
  equipLocalSkin,
  removeLocalSkin,
  syncCraftySkins,
  listCustomCapes,
  getCachedCustomCapes,
  removeCustomCape,
  readCustomCapeSource,
  setIngameCape,
  setIngameCapeEnabled,
  clearIngameCape,
  getIngameCape,
  startMsLogin,
  invalidateIpcCache,
  PlayerProfile,
  LocalSkin,
  CustomCape,
  SkinVariant,
} from "../ipc/commands";
import { SkinViewer, IdleAnimation, PlayerObject } from "skinview3d";
import {
  CircleGeometry,
  CanvasTexture,
  DoubleSide,
  MeshBasicMaterial,
  Mesh,
} from "three";
import {
  IconUpload,
  IconReload,
  IconTrash2,
  IconPlus,
  IconMinus,
  IconEdit,
  IconX,
  IconRotateCcw,
  IconMaximize2,
  IconMinimize2,
  IconMicrosoft,
  IconUser,
} from "../components/Icons";
import CapeChipThumb from "../components/CapeChipThumb";
import SkinAvatar from "../components/SkinAvatar";
import CustomCapeEditor from "../modals/CustomCapeEditor";
import {
  CapeAnimator,
  CapeCacheHandle,
  acquireCapeHandle,
  peekCapeHandle,
  invalidateCachedCape,
  bakeModCapeStrip,
  clampRes,
  clampScale,
  clampRot,
  ANIMATED_MAX_RES,
} from "../lib/cape";
import { normalizeHex } from "../lib/color";
import { initVoxelEmbers } from "../lib/embers";

/**
 * Idle animation with a subtle elytra breath.
 *
 * Extends skinview3d's IdleAnimation (the slow arm + cape sway) and, only when
 * the elytra is the active back-equipment, breathes the wings on the same slow
 * tempo so they read as alive instead of frozen — without ever spreading. The
 * body never leaves the upright idle stance — this is deliberately NOT the
 * flight pose.
 *
 * Wing angles come straight from the model's own joints: the folded rest is 15°
 * (0.2617994 rad) on the z axis. The breath flexes them a few degrees above
 * that rest and back, never opening anywhere near the flight spread (90°).
 */
class IdleElytraAnimation extends IdleAnimation {
  protected animate(player: PlayerObject): void {
    // Keep the normal idle body sway (arms, cape).
    super.animate(player);

    // Wings are only visible when the elytra is equipped — skip the work
    // (and leave the joints untouched) when the cape or nothing is shown.
    if (!player.elytra.visible) return;

    const FOLDED = 0.2617994; // 15° — the model's resting wing fold

    // Continuous breath, matched to the body's idle tempo. skinview3d's idle
    // arms/cape use `sin(progress) * small`, period 2π ≈ 6.3 s; we ride the
    // same `progress` so the flex syncs with the rest of the body. AMP is
    // ~2.3°, picked to be visibly alive but well under any "spreading" read,
    // and the (1 - cos)/2 form keeps the wings at-or-above FOLDED so they
    // never close tighter than the rest pose.
    const AMP = 0.04;
    const z = FOLDED + AMP * (1 - Math.cos(this.progress)) / 2;

    player.elytra.leftWing.rotation.x = FOLDED;
    player.elytra.leftWing.rotation.y = 0.01; // model's tiny offset to avoid z-fighting
    player.elytra.leftWing.rotation.z = z;
    player.elytra.updateRightWing();
  }
}

/**
 * Skin & cape changer — cinematic hero canvas redesign.
 *
 * The 3D model is the centerpiece. All chrome (variant toggle, action
 * buttons, cape gallery, saved skin library, carousel arrows) floats over
 * the canvas as glass overlays and auto-hides 1.5 s after the last mouse
 * movement, returning the screen to "just the model" at rest.
 *
 * Microsoft accounts only — offline accounts hit the disabled state since
 * Mojang has no concept of their UUID and any upload would 401.
 *
 * Texture pipeline: every skin / cape texture arrives from the backend as
 * a base64 `data:image/png;` URL. The webview never makes a request to
 * `textures.minecraft.net`, so there are no CORS or http/https scheme
 * issues — drop the data URL straight into skinview3d.
 */

// In-game cape state + the selected custom cape live at MODULE scope so they
// survive the screen remounting on navigation (the screen is mounted via
// `<Show>`, which unmounts it when you leave). Keeping them local caused a
// flicker: on every remount the selection reset to null, briefly highlighting
// "No cape" until the async state load resolved. Module scope + a one-time load
// means re-entering the screen reflects the real state immediately.
const [activeCustomCapeId, setActiveCustomCapeId] = createSignal<string | null>(
  activeCape()?.type === "custom" ? activeCape()!.id : null
);
const [ingameCapeId, setIngameCapeId] = createSignal<string | null>(
  activeCape()?.type === "custom" ? activeCape()!.id : null
);
const [ingameEnabled, setIngameEnabled] = createSignal(
  activeCape()?.type === "custom"
);
let ingameStateLoaded = false;

// Module-scope debounced + cooldown-protected Mojang skin upload queue.
// Persists across Skins screen unmounts so clicking a skin and switching tabs
// immediately still coalesces rapid clicks into one clean Mojang upload without
// ever hitting HTTP 429 or losing the user's chosen skin.
const SKIN_DEBOUNCE_MS = 1400;
const SKIN_COOLDOWN_MS = 4000;
const [skinSyncState, setSkinSyncState] = createSignal<"idle" | "pending" | "syncing" | "cooldown">("idle");
const [pendingSkinHash, setPendingSkinHash] = createSignal<string | null>(null);
const [pendingSkinName, setPendingSkinName] = createSignal<string | null>(null);
let pendingSkinJob: {
  accountId: string;
  skin: LocalSkin;
  prevUrl: string | null;
  prevVariant: SkinVariant | null;
} | null = null;
let skinUploadTimer: number | undefined;
let lastSkinUploadAt = 0;
let skinUploadInFlight = false;
let lastMojangSyncedHash: string | null = null;
let onActiveSkinSynced: ((updated: PlayerProfile) => void) | null = null;

function scheduleSkinUploadFlush(delayMs: number) {
  if (skinUploadTimer !== undefined) {
    window.clearTimeout(skinUploadTimer);
    skinUploadTimer = undefined;
  }
  skinUploadTimer = window.setTimeout(() => {
    skinUploadTimer = undefined;
    void flushPendingSkinUpload();
  }, Math.max(0, delayMs));
}

async function flushPendingSkinUpload() {
  if (skinUploadInFlight || !pendingSkinJob) return;
  const now = Date.now();
  const wait = SKIN_COOLDOWN_MS - (now - lastSkinUploadAt);
  if (wait > 0) {
    setSkinSyncState("cooldown");
    scheduleSkinUploadFlush(wait);
    return;
  }

  const job = pendingSkinJob;
  pendingSkinJob = null;

  // Account switched or signed out before flush — drop cleanly.
  if (account()?.id !== job.accountId) {
    setPendingSkinHash(null);
    setPendingSkinName(null);
    setSkinSyncState("idle");
    return;
  }

  // User clicked around and landed back on the skin Mojang already has — 0 API calls!
  if (lastMojangSyncedHash === job.skin.hash) {
    setPendingSkinHash(null);
    setPendingSkinName(null);
    setSkinSyncState("idle");
    return;
  }

  skinUploadInFlight = true;
  setSkinSyncState("syncing");
  try {
    const updated = await equipLocalSkin(job.skin.hash);
    lastSkinUploadAt = Date.now();
    lastMojangSyncedHash = job.skin.hash;

    // Only apply returned profile if the user hasn't already queued another skin mid-upload.
    if (!pendingSkinJob) {
      const active = updated.skins.find((s) => s.state === "ACTIVE") ?? updated.skins[0];
      if (active?.texture) {
        setActiveSkinUrl(active.texture);
      }
      onActiveSkinSynced?.(updated);
      setPendingSkinHash(null);
      setPendingSkinName(null);
      setSkinSyncState("idle");
      showToast({ title: `${job.skin.name} equipped`, type: "success", autoCloseMs: 2200 });
    }
  } catch (e) {
    const msg = String(e);
    if (msg.includes("429") || msg.toLowerCase().includes("rate limit")) {
      // Back off cleanly on Mojang 429 and keep the user's queued choice to retry once cooldown passes.
      lastSkinUploadAt = Date.now() + 6000;
      if (!pendingSkinJob) {
        pendingSkinJob = job;
      }
      setSkinSyncState("cooldown");
      scheduleSkinUploadFlush(SKIN_COOLDOWN_MS + 6000);
      showToast({
        title: "Mojang rate limit",
        message: "Waiting a few seconds before syncing your selected skin…",
        type: "info",
        autoCloseMs: 3200,
      });
    } else {
      if (!pendingSkinJob) {
        setActiveSkinUrl(job.prevUrl);
        setPendingSkinHash(null);
        setPendingSkinName(null);
        setSkinSyncState("idle");
      }
      showToast({ title: "Equip failed", message: msg, type: "error" });
    }
  } finally {
    skinUploadInFlight = false;
    if (pendingSkinJob && skinUploadTimer === undefined) {
      const remaining = Math.max(SKIN_DEBOUNCE_MS, SKIN_COOLDOWN_MS - (Date.now() - lastSkinUploadAt));
      setSkinSyncState(remaining > SKIN_DEBOUNCE_MS ? "cooldown" : "pending");
      scheduleSkinUploadFlush(remaining);
    }
  }
}

const Skins: Component = () => {
  const isOfflineAccount = () => !account();
  const [loggingIn, setLoggingIn] = createSignal(false);

  const [profile, { refetch: refetchProfile, mutate: mutateProfile }] = createResource(
    () => account(),
    async (): Promise<PlayerProfile | null> => {
      try {
        return await getSkinProfile();
      } catch (e) {
        if (account()) {
          showToast({ title: "Couldn't load profile", message: String(e), type: "error" });
        }
        return null;
      }
    }
  );

  const [localSkins, { refetch: refetchLocal }] = createResource(
    () => account(),
    async () => {
      try {
        return await listLocalSkins();
      } catch {
        return [];
      }
    }
  );

  // Selected skin variant. Starts `null` (unknown) rather than defaulting to
  // a concrete value: the screen fully remounts on every navigation, and the
  // profile loads asynchronously, so a hardcoded default would flash the wrong
  // toggle as "active" for a frame before the profile resolves. While null,
  // neither toggle is highlighted — the profile-load effect sets the real
  // variant once it arrives.
  const [variant, setVariant] = createSignal<SkinVariant | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [capeCooldownUntil, setCapeCooldownUntil] = createSignal(0);
  const isCapeOnCooldown = () => Date.now() < capeCooldownUntil();
  const [showElytra, setShowElytra] = createSignal(false);

  // Sync module-scope custom cape selection from the already-loaded global
  // `activeCape()` before effects run, so entering Skins after startup never
  // waits on `getIngameCape()` before knowing a custom cape is equipped.
  const initialGlobalCape = activeCape();
  if (!ingameStateLoaded && initialGlobalCape?.type === "custom") {
    setActiveCustomCapeId(initialGlobalCape.id);
    setIngameCapeId(initialGlobalCape.id);
    setIngameEnabled(true);
  }

  // Local custom capes (display-only — never sent to Mojang). `activeCustomCapeId`
  // is the cape currently shown on the model; when set it overrides the Mojang
  // cape in the display effect. Selecting a Mojang cape or "No cape" clears it.
  // Seeded synchronously from the IPC cache when warm so the active cape and
  // locker tiles are ready on frame 0 with zero loading flicker.
  const [customCapes, { refetch: refetchCustomCapes }] = createResource<CustomCape[]>(
    async () => {
      try {
        return await listCustomCapes();
      } catch {
        return [];
      }
    },
    { initialValue: getCachedCustomCapes() },
  );
  const [showCapeEditor, setShowCapeEditor] = createSignal(false);
  const [editingCape, setEditingCape] = createSignal<CustomCape | null>(null);
  // In-game cape (companion mod): `ingameCapeId`/`ingameEnabled` are module-scope
  // (above) so they persist across remounts; `ingameBusy` is transient per-mount.
  const [ingameBusy, setIngameBusy] = createSignal(false);

  // Active skin texture, handed to the cape editor so its 3D preview shows the
  // user's own body instead of an empty stand.
  const activeSkinTexture = (): string | undefined => {
    const p = profile();
    const a = p?.skins.find((s) => s.state === "ACTIVE") ?? p?.skins[0];
    if (a?.texture) return a.texture;
    if (activeOfflineSkin()) return activeOfflineSkin()!.texture;
    if (isOfflineAccount()) return getDummySkinDataUrl(variant() ?? "CLASSIC");
    const local = localSkins();
    if (local && local.length > 0) return local[0].texture;
    return undefined;
  };

  // Zen mode: hides floating HUD & drawer for an unobstructed character showcase view.
  const [zenMode, setZenMode] = createSignal(false);
  const [lockerTab, setLockerTab] = createSignal<"skins" | "capes">("skins");

  const activeSkinName = () => {
    const pendingName = pendingSkinName();
    if (pendingName) return pendingName;
    const skins = localSkins() ?? [];
    if (isOfflineAccount()) {
      return activeOfflineSkin()?.name || "Local Skin";
    }
    const p = profile();
    const active = p?.skins.find((s) => s.state === "ACTIVE") ?? p?.skins[0];
    if (active) {
      const match = skins.find((s) => s.texture === active.texture);
      if (match) return match.name;
    }
    return account()?.name || "Active Skin";
  };

  const activeCapeName = () => {
    const cid = activeCustomCapeId();
    if (cid) {
      const custom = (customCapes() ?? []).find((c) => c.id === cid);
      if (custom) return custom.name;
    }
    const mojangActive = profile()?.capes.find((c) => c.state === "ACTIVE");
    if (mojangActive) return mojangActive.alias;
    return "No Cape";
  };

  const onStripWheel = (e: WheelEvent) => {
    const el = e.currentTarget as HTMLDivElement;
    if (el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    }
  };

  let fileInputRef: HTMLInputElement | undefined;
  let viewerCanvas: HTMLCanvasElement | undefined;
  let particleCanvas: HTMLCanvasElement | undefined;
  let viewer: SkinViewer | undefined;
  let stageEl: HTMLDivElement | undefined;
  let shadowMesh: Mesh | undefined;
  let shadowMaterial: MeshBasicMaterial | undefined;
  let shadowTexture: CanvasTexture | undefined;

  // 360° Studio Spin-Swap state: fires only when switching from an already-loaded
  // skin to a different texture, swapping the skin cleanly at the ~180° midpoint.
  const SPIN_DURATION = 0.58;
  const CAPE_FLUTTER_DURATION = 0.48;
  let lastLoadedSkinTex: string | null = null;
  let lastLoadedSkinModel: "slim" | "default" | null = null;
  let lastLoadedCapeKey: string | null = null;
  const spinAnim: {
    active: boolean;
    elapsed: number;
    swapped: boolean;
    pendingTexture: string | null;
    pendingModel: "slim" | "default";
  } = {
    active: false,
    elapsed: 0,
    swapped: true,
    pendingTexture: null,
    pendingModel: "default",
  };
  let capeFlutterElapsed = CAPE_FLUTTER_DURATION;

  const applySkin = (texture: string, model: "slim" | "default", allowSpin: boolean) => {
    if (!viewer) return;
    // If a spin is already queued for this exact texture, keep the pending model synced
    // so the accompanying variant effect doesn't cut the spin short.
    if (spinAnim.active && !spinAnim.swapped && spinAnim.pendingTexture === texture) {
      spinAnim.pendingModel = model;
      lastLoadedSkinModel = model;
      return;
    }
    if (lastLoadedSkinTex === texture && lastLoadedSkinModel === model) return;

    const isSkinChange = lastLoadedSkinTex !== null && lastLoadedSkinTex !== texture;
    lastLoadedSkinTex = texture;
    lastLoadedSkinModel = model;

    if (allowSpin && isSkinChange) {
      spinAnim.active = true;
      spinAnim.elapsed = 0;
      spinAnim.swapped = false;
      spinAnim.pendingTexture = texture;
      spinAnim.pendingModel = model;
      return;
    }

    try {
      viewer.loadSkin(texture, { model });
    } catch (e) {
      console.error("Skin load failed:", e);
    }
  };

  // Manual zoom for the player model. skinview3d's `zoom` is a camera-distance
  // factor (higher = closer / bigger model). We keep wheel-zoom off the
  // built-in OrbitControls and drive a single signal instead, so the +/-
  // buttons and the scroll wheel share one clamped source of truth. 0.62 is
  // the default framing that fits the model + pedestal at every idle angle.
  const ZOOM_MIN = 0.4;
  const ZOOM_MAX = 1.8;
  const ZOOM_STEP = 0.16;
  const ZOOM_DEFAULT = 0.62;
  const [zoomLevel, setZoomLevel] = createSignal(ZOOM_DEFAULT);
  const applyZoom = (z: number) => {
    const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
    setZoomLevel(clamped);
    if (viewer) viewer.zoom = clamped;
  };
  const zoomIn = () => applyZoom(zoomLevel() + ZOOM_STEP);
  const zoomOut = () => applyZoom(zoomLevel() - ZOOM_STEP);
  const CAM_ORBIT_DURATION = 0.52;
  const CAPE_VIEW_AZIMUTH = Math.PI; // Straight-on 180° back view matching the dead-center front pose
  const camOrbit = {
    active: false,
    elapsed: 0,
    startAngle: 0,
    deltaAngle: 0,
    horizR: 60,
    offsetY: 0,
  };
  const orbitCameraTo = (targetAngle: number) => {
    if (!viewer) return;
    const t = viewer.controls.target;
    const ox = viewer.camera.position.x - t.x;
    const oy = viewer.camera.position.y - t.y;
    const oz = viewer.camera.position.z - t.z;
    const totalR = Math.hypot(ox, oy, oz) || 60;
    let horizR = Math.hypot(ox, oz);
    let offsetY = oy;
    if (horizR < 4) {
      // Camera was dragged nearly straight overhead; ease down to a clean viewing elevation.
      horizR = totalR * 0.96;
      offsetY = totalR * 0.12;
    }
    const startAngle = Math.atan2(ox, oz);
    let delta = (targetAngle - startAngle) % (Math.PI * 2);
    if (delta > Math.PI) delta -= Math.PI * 2;
    if (delta < -Math.PI) delta += Math.PI * 2;
    if (Math.abs(delta) < 0.04) {
      camOrbit.active = false;
      return;
    }
    camOrbit.active = true;
    camOrbit.elapsed = 0;
    camOrbit.startAngle = startAngle;
    camOrbit.deltaAngle = delta;
    camOrbit.horizR = horizR;
    camOrbit.offsetY = offsetY;
  };
  let prevLockerTab: "skins" | "capes" = lockerTab();
  createEffect(() => {
    const tab = lockerTab();
    if (tab === prevLockerTab) return;
    prevLockerTab = tab;
    orbitCameraTo(tab === "capes" ? CAPE_VIEW_AZIMUTH : 0);
  });

  const resetCamera = () => {
    camOrbit.active = false;
    setZoomLevel(ZOOM_DEFAULT);
    if (!viewer) return;
    viewer.controls.reset();
    viewer.controls.target.set(0, 0, 0);
    viewer.resetCameraPose();
    viewer.zoom = ZOOM_DEFAULT;
    viewer.controls.update();
  };

  // Smooth continuous head-tracking across the wardrobe/capes strip (no gap flicker)
  let lockerLook: { active: boolean; normX: number } = { active: false, normX: 0 };
  const onDrawerPointerMove = (e: PointerEvent) => {
    const inStrip = Boolean((e.target as HTMLElement | null)?.closest(".locker-strip"));
    if (!inStrip || !stageEl) {
      lockerLook.active = false;
      return;
    }
    const stageRect = stageEl.getBoundingClientRect();
    const sx = stageRect.left + stageRect.width / 2;
    const normX = Math.max(-1, Math.min(1, (e.clientX - sx) / Math.max(180, stageRect.width * 0.36)));
    lockerLook.active = true;
    lockerLook.normX = normX;
  };
  const onDrawerPointerLeave = () => {
    lockerLook.active = false;
  };
  const onStageWheel = (e: WheelEvent) => {
    e.preventDefault();
    // deltaY > 0 = scroll down = zoom out. Scale by a small factor for a
    // smooth feel regardless of the device's wheel granularity.
    applyZoom(zoomLevel() - e.deltaY * 0.0012);
  };

  // Animated custom capes drive a live frame loop instead of a static texture.
  // We keep one animator for the main viewer and track which cape it's playing
  // so the display effect can re-run (e.g. on elytra toggle) without restarting
  // it. `getParams` reads the live transform + elytra each frame.
  let capeAnimator: CapeAnimator | undefined;
  let capeHandle: CapeCacheHandle | null = null;
  let animatorCapeId: string | null = null;

  const resolveCustomCape = (id: string | null): CustomCape | undefined => {
    if (!id) return undefined;
    const fromList = (customCapes() ?? []).find((c) => c.id === id);
    if (fromList) return fromList;
    const global = activeCape();
    if (global?.type === "custom" && global.id === id) return global.customCape;
    return undefined;
  };

  const ensureAnimator = (): CapeAnimator => {
    if (!capeAnimator) {
      capeAnimator = new CapeAnimator(viewer!, () => {
        const live = resolveCustomCape(animatorCapeId);
        const t = live?.transform;
        return {
          dx: t?.dx ?? 0,
          dy: t?.dy ?? 0,
          scale: clampScale(t?.scale),
          rot: clampRot(t?.rot),
          bg: normalizeHex(t?.bg, "#2b2740"),
          res: clampRes(t?.res),
          solid: t?.solid ?? false,
          elytra: showElytra(),
        };
      });
    }
    return capeAnimator;
  };

  const startCapeAnimation = async (cape: CustomCape) => {
    animatorCapeId = cape.id; // mark up-front so re-runs don't double-start
    const backEquipment = showElytra() ? "elytra" : "cape";

    // Fast path: already decoded in the shared cape cache → paint synchronously on frame 0 (0ms).
    const hit = peekCapeHandle(cape.id);
    if (hit) {
      capeHandle?.release();
      capeHandle = hit;
      const anim = ensureAnimator();
      anim.setPaused(showCapeEditor());
      anim.startWithSource(hit.asset.frameSrc, false);
      return;
    }

    // Cold path: paint the baked poster PNG immediately so the model is never capeless
    // while the source image fetches and decodes frame 0.
    try {
      const r = viewer?.loadCape(cape.texture, { backEquipment }) as unknown as
        | Promise<unknown>
        | undefined;
      if (r && typeof r.then === "function") r.catch(() => {});
    } catch {
      // ignore
    }

    try {
      const handle = await acquireCapeHandle(cape.id, () => readCustomCapeSource(cape.id));
      if (animatorCapeId !== cape.id || !viewer) {
        handle.release();
        return;
      }
      capeHandle?.release();
      capeHandle = handle;
      const anim = ensureAnimator();
      anim.setPaused(showCapeEditor());
      anim.startWithSource(handle.asset.frameSrc, false);
    } catch (e) {
      console.error("Animated cape failed, falling back to static frame:", e);
      // Fall back to the stored poster texture so the cape still shows.
      try {
        viewer?.loadCape(cape.texture, { backEquipment: showElytra() ? "elytra" : "cape" });
      } catch {
        // viewer gone; ignore
      }
    }
  };

  const stopCapeAnimation = () => {
    capeAnimator?.stop();
    capeHandle?.release();
    capeHandle = null;
    animatorCapeId = null;
  };

  // Pause the background 3D cape animator while Cape Studio modal is open so
  // both WebGL loops don't compete for frame time.
  createEffect(() => {
    capeAnimator?.setPaused(showCapeEditor());
  });

  // Size the canvas to a PORTRAIT rect that scales with the stage height.
  // A humanoid model is ~2x taller than its max rotational width, so a tall
  // narrow canvas fills with the model (appears large) instead of wasting
  // horizontal space like a square would, and lets the side docks sit close.
  // Height drives the size and grows with the window; width is 80% of height,
  // chosen to fit an open elytra spread (each wing tip lands roughly ±13.5
  // world units at the idle flutter's apex, vs ±6 for the body alone) with a
  // small margin. A tighter ratio looked great with just the skin but clipped
  // the wings on every flutter peak.
  const computeCanvasSize = () => {
    if (!viewer || !stageEl) return;
    const rect = stageEl.getBoundingClientRect();
    const drawerReserve = zenMode() ? 0 : 185;
    const availH = Math.max(280, rect.height - drawerReserve);
    const h = Math.min(availH * 1.02, 860);
    const w = Math.min(rect.width, h * 0.92);
    if (h > 0 && w > 0) viewer.setSize(Math.round(w), Math.round(h));
  };

  createEffect(() => {
    zenMode();
    // Re-fit canvas smoothly whenever Zen mode toggles the bottom drawer.
    requestAnimationFrame(computeCanvasSize);
  });

  onMount(() => {
    if (!viewerCanvas) return;
    viewer = new SkinViewer({
      canvas: viewerCanvas,
      width: 400,
      height: 520,
      skin: undefined,
    });
    const anim = new IdleElytraAnimation();
    // Critically-damped 2nd-order spring for silky, flicker-free head tracking
    let curYaw = 0;
    let curPitch = 0;
    let velYaw = 0;
    let velPitch = 0;
    let lastNow = performance.now();
    const STIFFNESS = 64;
    const DAMPING = 2 * Math.sqrt(STIFFNESS); // zeta = 1.0 (zero overshoot)

    anim.addAnimation((player) => {
      const now = performance.now();
      const dt = Math.min(Math.max((now - lastNow) / 1000, 0), 0.05);
      lastNow = now;

      let goalYaw = 0;
      let goalPitch = 0;
      if (lockerLook.active && !zenMode()) {
        const facingFront = !viewer || viewer.camera.position.z >= -4;
        if (facingFront) {
          goalYaw = Math.max(-0.54, Math.min(0.54, lockerLook.normX * 0.50));
          goalPitch = 0.32;
        } else {
          // Looking at the back (e.g. inspecting capes): glance subtly over the shoulder
          goalYaw = Math.max(-0.56, Math.min(0.56, -lockerLook.normX * 0.50));
          goalPitch = 0.22;
        }
      }

      if (dt > 0) {
        velYaw += (STIFFNESS * (goalYaw - curYaw) - DAMPING * velYaw) * dt;
        velPitch += (STIFFNESS * (goalPitch - curPitch) - DAMPING * velPitch) * dt;
        curYaw += velYaw * dt;
        curPitch += velPitch * dt;
      }

      player.skin.head.rotation.y = curYaw;
      player.skin.head.rotation.x = curPitch;

      // 360° Studio Spin-Swap with micro-hop, dynamic floor shadow, and centrifugal limb/cape physics
      if (spinAnim.active && viewer) {
        spinAnim.elapsed += dt;
        const p = Math.min(1, spinAnim.elapsed / SPIN_DURATION);
        // Smooth acceleration into peak velocity at ~180° (p ≈ 0.27), silky studio ease-out settle
        const ease =
          p < 0.15
            ? (p / 0.15) * (p / 0.15) * 0.22
            : 0.22 + 0.78 * (1 - Math.pow(1 - (p - 0.15) / 0.85, 2.8));
        const spinVel = Math.sin(Math.pow(p, 0.72) * Math.PI);
        const hop = Math.sin(p * Math.PI) * Math.sin(p * Math.PI) * 1.55;

        // Swap texture seamlessly while the character faces away at peak spin velocity
        if (!spinAnim.swapped && ease >= 0.48 && spinAnim.pendingTexture) {
          spinAnim.swapped = true;
          try {
            viewer.loadSkin(spinAnim.pendingTexture, { model: spinAnim.pendingModel });
          } catch (e) {
            console.error("Skin swap load failed:", e);
          }
        }

        if (p >= 1) {
          spinAnim.active = false;
          spinAnim.pendingTexture = null;
          viewer.playerWrapper.rotation.y = 0;
          viewer.playerWrapper.position.y = 0;
          player.skin.leftLeg.rotation.x = 0;
          player.skin.rightLeg.rotation.x = 0;
          if (shadowMesh) shadowMesh.scale.set(1, 1, 1);
          if (shadowMaterial) shadowMaterial.opacity = 1;
        } else {
          viewer.playerWrapper.rotation.y = ease * Math.PI * 2;
          viewer.playerWrapper.position.y = hop;
          player.skin.leftArm.rotation.z -= spinVel * 0.26;
          player.skin.rightArm.rotation.z += spinVel * 0.26;
          player.skin.leftLeg.rotation.x = spinVel * 0.14;
          player.skin.rightLeg.rotation.x = -spinVel * 0.14;
          if (player.cape.visible) {
            player.cape.rotation.x += spinVel * 0.46;
          }
          if (player.elytra.visible) {
            player.elytra.leftWing.rotation.z += spinVel * 0.22;
            player.elytra.updateRightWing();
          }
          const hopFrac = hop / 1.55;
          if (shadowMesh) {
            const s = 1 - hopFrac * 0.20;
            shadowMesh.scale.set(s, s, 1);
          }
          if (shadowMaterial) {
            shadowMaterial.opacity = 1 - hopFrac * 0.34;
          }
        }
      }

      // Smooth camera orbit when switching between Wardrobe (front) and Capes & Wings (back)
      if (camOrbit.active && viewer) {
        camOrbit.elapsed += dt;
        const p = Math.min(1, camOrbit.elapsed / CAM_ORBIT_DURATION);
        const ease = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
        const angle = camOrbit.startAngle + camOrbit.deltaAngle * ease;
        const t = viewer.controls.target;
        viewer.camera.position.set(
          t.x + Math.sin(angle) * camOrbit.horizR,
          t.y + camOrbit.offsetY,
          t.z + Math.cos(angle) * camOrbit.horizR,
        );
        viewer.controls.update();
        if (p >= 1) camOrbit.active = false;
      }

      // Subtle cape/elytra flutter impulse when equipping a new cape
      if (capeFlutterElapsed < CAPE_FLUTTER_DURATION) {
        capeFlutterElapsed += dt;
        const cp = Math.min(1, capeFlutterElapsed / CAPE_FLUTTER_DURATION);
        const billow = Math.sin(cp * Math.PI) * Math.exp(-cp * 2.1);
        if (player.cape.visible) {
          player.cape.rotation.x += billow * 0.44;
        }
        if (player.elytra.visible) {
          player.elytra.leftWing.rotation.z += billow * 0.18;
          player.elytra.updateRightWing();
        }
      }
    });
    viewer.animation = anim;
    viewer.controls.enableZoom = false;
    // Cancel auto-orbit immediately if the user grabs the canvas to drag manually.
    const onControlStart = () => {
      camOrbit.active = false;
    };
    viewer.controls.addEventListener("start", onControlStart);
    onCleanup(() => viewer?.controls.removeEventListener("start", onControlStart));
    // Zoom out from the default (0.9) so the full model fits with comfortable headroom.
    viewer.zoom = zoomLevel();
    viewer.controls.saveState();

    // Clean frameless studio floor: only a subtle, natural black contact shadow
    // right beneath the boots (scene Y ≈ -16 in skinview3d's PlayerObject space).
    const size = 128;
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const ctx2d = c.getContext("2d")!;
    const g = ctx2d.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0.0, "rgba(0, 0, 0, 0.62)");
    g.addColorStop(0.42, "rgba(0, 0, 0, 0.28)");
    g.addColorStop(0.74, "rgba(0, 0, 0, 0.06)");
    g.addColorStop(1.0, "rgba(0, 0, 0, 0)");
    ctx2d.fillStyle = g;
    ctx2d.fillRect(0, 0, size, size);

    shadowTexture = new CanvasTexture(c);
    shadowMaterial = new MeshBasicMaterial({
      map: shadowTexture,
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
    });
    shadowMesh = new Mesh(new CircleGeometry(8.4, 48), shadowMaterial);
    shadowMesh.rotation.x = -Math.PI / 2;
    shadowMesh.position.y = -16.03;
    viewer.scene.add(shadowMesh);

    computeCanvasSize();
    const ro = new ResizeObserver(computeCanvasSize);
    if (stageEl) ro.observe(stageEl);
    onCleanup(() => ro.disconnect());

    if (particleCanvas && stageEl) {
      const destroyParticles = initVoxelEmbers(particleCanvas, stageEl, {
        count: 85,
        vpX: 0.5,
        vpY: 0.46,
        floorOrigin: true,
      });
      onCleanup(destroyParticles);
    }
  });

  // Auto-hide the floating dock while on the Skins screen so the Character Studio
  // stays unobstructed. Reveals when the cursor nears bottom.
  createEffect(() => {
    setDockHidden(true);
  });
  onCleanup(() => setDockHidden(false));

  onCleanup(() => {
    stopCapeAnimation();
    shadowMaterial?.dispose();
    shadowTexture?.dispose();
    shadowMesh = undefined;
    shadowMaterial = undefined;
    shadowTexture = undefined;
    viewer?.dispose();
    viewer = undefined;
  });

  // Push the active skin into the 3D viewer whenever the profile or offline skin changes.
  // Plays the 360° Studio Spin-Swap when switching skins (never on initial mount).
  // Falls back immediately to `activeSkinUrl()` while `profile()` is loading or
  // rate-limited so the 3D character is NEVER invisible on screen entry.
  createEffect(() => {
    if (!viewer) return;
    const isOffline = isOfflineAccount();
    if (isOffline) {
      const offSkin = activeOfflineSkin();
      if (offSkin) {
        setVariant(offSkin.variant);
        applySkin(offSkin.texture, offSkin.variant === "SLIM" ? "slim" : "default", true);
      } else {
        const v = variant() ?? offlineDummyVariant();
        setVariant(v);
        applySkin(getDummySkinDataUrl(v), v === "SLIM" ? "slim" : "default", true);
      }
      return;
    }

    // If the user has an in-flight/debounced local skin preview, render it immediately
    // on remount rather than briefly reverting to the previous Mojang profile texture.
    if (pendingSkinJob) {
      const { skin } = pendingSkinJob;
      setVariant(skin.variant);
      applySkin(skin.texture, skin.variant === "SLIM" ? "slim" : "default", false);
      return;
    }

    const p = profile();
    const active = p?.skins.find((s) => s.state === "ACTIVE") ?? p?.skins[0];
    if (active) {
      setVariant(active.variant);
      applySkin(active.texture, active.variant === "SLIM" ? "slim" : "default", true);
      // Record which library hash matches Mojang's active skin so re-clicking it is a 0-call no-op.
      const libMatch = (localSkins() ?? []).find((s) => s.texture === active.texture);
      if (libMatch) lastMojangSyncedHash = libMatch.hash;
      return;
    }

    // Fallback: profile still loading or failed (e.g. transient Mojang 429) — show
    // the already-known global `activeSkinUrl()` immediately so the model never vanishes!
    const fallbackUrl = activeSkinUrl();
    if (fallbackUrl) {
      const v = variant() ?? "CLASSIC";
      applySkin(fallbackUrl, v === "SLIM" ? "slim" : "default", false);
    }
  });

  // Show the active cape on the model whenever the profile or the cape/elytra
  // toggle changes. Only the back-equipment swaps between "cape" and "elytra";
  // the model keeps its idle animation with no flying pose or transition, so
  // the elytra simply appears on the player's back.
  createEffect(() => {
    const elytra = showElytra();
    const customId = activeCustomCapeId();
    const p = profile();
    if (!viewer) return;

    const cc = resolveCustomCape(customId);
    const activeMojangCape = p?.capes.find((c) => c.state === "ACTIVE");
    const capeKey = `${elytra ? "e" : "c"}|${cc ? `custom:${cc.id}` : `mojang:${activeMojangCape?.id ?? ""}`}`;
    const capeChanged = lastLoadedCapeKey !== null && lastLoadedCapeKey !== capeKey;
    if (capeChanged) {
      capeFlutterElapsed = 0;
    }
    lastLoadedCapeKey = capeKey;

    // Animated custom cape → drive the live frame loop. The animator reads the
    // elytra toggle live each frame, so a re-run from toggling elytra must NOT
    // restart it — just force an immediate re-upload so Cape ↔ Elytra swaps in 0ms.
    if (cc && cc.transform.animated) {
      if (animatorCapeId !== cc.id) {
        stopCapeAnimation();
        startCapeAnimation(cc);
      } else if (capeChanged) {
        capeAnimator?.render(true);
      }
      return;
    }

    // Not an animated custom cape — make sure any running animation is stopped
    // before we paint a static texture.
    stopCapeAnimation();

    // A locally-selected static custom cape wins over the Mojang cape — it's a
    // display-only override that lives entirely in the viewer.
    if (cc) {
      // Rendered with skinview3d's default nearest filtering (crisp texels)
      // so the cape's baked resolution shows as a real pixel grid, matching
      // the editor preview. loadCape is async for a data-URL source, so
      // guard the returned promise's rejection.
      const r = viewer.loadCape(cc.texture, {
        backEquipment: elytra ? "elytra" : "cape",
      }) as unknown as Promise<unknown> | undefined;
      if (r && typeof (r as { then?: unknown }).then === "function") {
        r.catch((e) => console.error("Custom cape load failed:", e));
      }
      return;
    }

    if (activeMojangCape) {
      try {
        viewer.loadCape(activeMojangCape.texture, {
          backEquipment: elytra ? "elytra" : "cape",
        });
      } catch (e) {
        console.error("Cape load failed:", e);
      }
    } else {
      viewer.resetCape();
    }
  });

  // Re-load skin on local variant toggle (Classic ↔ Slim).
  createEffect(() => {
    const v = variant();
    const p = profile();
    if (!viewer) return;
    if (isOfflineAccount()) {
      const offSkin = activeOfflineSkin();
      if (offSkin) {
        applySkin(offSkin.texture, v === "SLIM" ? "slim" : "default", false);
      } else {
        const targetV = v ?? "CLASSIC";
        applySkin(getDummySkinDataUrl(targetV), targetV === "SLIM" ? "slim" : "default", false);
      }
      return;
    }
    if (!p) return;
    const active = p.skins.find((s) => s.state === "ACTIVE") ?? p.skins[0];
    if (active) {
      applySkin(active.texture, v === "SLIM" ? "slim" : "default", false);
    }
  });

  // ─── Actions ───

  const handleStartLogin = async () => {
    if (loggingIn()) return;
    setLoggingIn(true);
    try {
      await startMsLogin();
      await refetchAccount();
      const p = await refetchProfile();
      await refetchLocal();
      invalidateIpcCache("list_custom_capes");
      await refetchCustomCapes();
      await refreshActiveCape(p);
      showToast({ title: "Account connected", message: "Signed in with Microsoft", type: "success" });
    } catch (e: any) {
      const msg = typeof e === "string" ? e : e?.message || "Login failed";
      if (msg !== "Login cancelled") {
        showToast({ title: "Sign-in failed", message: msg, type: "error" });
      }
    } finally {
      setLoggingIn(false);
    }
  };

  const handleUpload = () => fileInputRef?.click();

  /**
   * Push an authoritative PlayerProfile returned by a skin mutation straight into
   * both local state and the global `activeSkinUrl` signal so the Titlebar avatar,
   * Account dropdown, Account screen, and Home CharacterStage stay in lockstep.
   */
  const syncProfileToGlobals = (updated: PlayerProfile, alreadySpun = false) => {
    const active = updated.skins.find((s) => s.state === "ACTIVE") ?? updated.skins[0];
    if (active?.texture) {
      if (alreadySpun) {
        // Mojang re-encodes PNG bytes on upload; mark the canonical texture as
        // already applied so the profile effect doesn't trigger a second spin.
        lastLoadedSkinTex = active.texture;
        lastLoadedSkinModel = active.variant === "SLIM" ? "slim" : "default";
      }
      setActiveSkinUrl(active.texture);
      setVariant(active.variant);
    }
    mutateProfile(updated);
  };

  // Wire module-level background sync callback to this mounted screen instance
  onMount(() => {
    onActiveSkinSynced = (updated) => syncProfileToGlobals(updated, true);
  });
  onCleanup(() => {
    onActiveSkinSynced = null;
  });

  const handleFileSelected = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;

    setBusy("upload");
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const name = file.name.replace(/\.png$/i, "") || "Custom skin";
      // Fall back to Classic if the profile hasn't resolved the variant yet
      // (variant() is null until then). In practice the profile is loaded by
      // the time the user can click Upload.
      const v = variant() ?? "CLASSIC";

      if (isOfflineAccount()) {
        const newLocal = await addLocalSkin(name, bytes, v);
        await refetchLocal();
        setActiveOfflineSkin(newLocal);
        setActiveSkinUrl(newLocal.texture);
        applySkin(newLocal.texture, v === "SLIM" ? "slim" : "default", true);
        showToast({
          title: "Skin imported",
          message: `${name} (${v === "SLIM" ? "Slim" : "Classic"}) saved to wardrobe`,
          type: "success",
        });
        return;
      }

      const updated = await uploadSkin(bytes, v, true, name);
      syncProfileToGlobals(updated);
      await refetchLocal();
      showToast({
        title: "Skin equipped",
        message: `${name} (${v === "SLIM" ? "Slim" : "Classic"})`,
        type: "success",
      });
    } catch (err) {
      showToast({ title: "Skin upload failed", message: String(err), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  const handleReset = async () => {
    setBusy("reset");
    try {
      if (isOfflineAccount()) {
        setActiveOfflineSkin(null);
        setOfflineDummyVariant("CLASSIC");
        setVariant("CLASSIC");
        setActiveSkinUrl(null);
        if (viewer) {
          viewer.loadSkin(getDummySkinDataUrl("CLASSIC"), {
            model: "default",
          });
        }
        showToast({ title: "Skin reset to default dummy", type: "success" });
        return;
      }
      const updated = await resetSkin();
      syncProfileToGlobals(updated);
      showToast({ title: "Skin reset to default", type: "success" });
    } catch (e) {
      showToast({ title: "Reset failed", message: String(e), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  const handleRefresh = async () => {
    setBusy("refresh");
    try {
      if (!isOfflineAccount()) {
        const updated = await getSkinProfile(true);
        syncProfileToGlobals(updated, true);
      }
      await refetchLocal();
      invalidateIpcCache("list_custom_capes");
      await refetchCustomCapes();
      showToast({ title: "Character studio refreshed", type: "info", autoCloseMs: 1500 });
    } catch (e) {
      showToast({ title: "Couldn't refresh profile", message: String(e), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  const handleSyncHistory = async () => {
    if (busy() !== null) return;
    if (isOfflineAccount()) {
      showToast({
        title: "Microsoft account required",
        message: "Skin history sync from Crafty.gg requires an official Minecraft account.",
        type: "info",
      });
      return;
    }
    setBusy("sync");
    try {
      const res = await syncCraftySkins();
      await refetchLocal();
      if (res.added > 0) {
        showToast({
          title: "Skins synced",
          message: `Imported ${res.added} previous skin${res.added === 1 ? "" : "s"} from Crafty.gg`,
          type: "success",
        });
      } else if (res.total > 0) {
        showToast({
          title: "Wardrobe up to date",
          message: `All ${res.total} skins from your account history are already saved.`,
          type: "info",
        });
      } else {
        showToast({
          title: "No skin history",
          message: "No previous skins found on Crafty.gg for this account.",
          type: "info",
        });
      }
    } catch (e) {
      showToast({
        title: "Sync failed",
        message: String(e),
        type: "error",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleEquipLocal = async (skin: LocalSkin) => {
    // Allow rapid browsing/previewing at any time — only block during unrelated
    // heavy operations (e.g. file upload or profile reset).
    if (busy() !== null) return;
    const prevUrl = pendingSkinJob?.prevUrl ?? activeSkinUrl();
    const prevVariant = pendingSkinJob?.prevVariant ?? variant();

    // Instant 360° spin-swap + immediate global sync so Titlebar avatar,
    // Account dropdown, and Home CharacterStage feel zero-latency.
    setVariant(skin.variant);
    setActiveSkinUrl(skin.texture);
    if (viewer) {
      applySkin(skin.texture, skin.variant === "SLIM" ? "slim" : "default", true);
    }

    if (isOfflineAccount()) {
      setActiveOfflineSkin(skin);
      showToast({ title: `${skin.name} previewed`, type: "success", autoCloseMs: 1800 });
      return;
    }

    const accId = account()?.id;
    if (!accId) return;

    // Clicking back to the skin Mojang already has cancels any pending upload (0 API calls!).
    if (lastMojangSyncedHash === skin.hash && !skinUploadInFlight) {
      if (skinUploadTimer !== undefined) {
        window.clearTimeout(skinUploadTimer);
        skinUploadTimer = undefined;
      }
      pendingSkinJob = null;
      setPendingSkinHash(null);
      setPendingSkinName(null);
      setSkinSyncState("idle");
      return;
    }

    // Coalesce rapid wardrobe clicks into a single debounced + cooldown-protected Mojang upload.
    pendingSkinJob = { accountId: accId, skin, prevUrl, prevVariant };
    setPendingSkinHash(skin.hash);
    setPendingSkinName(skin.name);
    const cooldownLeft = Math.max(0, SKIN_COOLDOWN_MS - (Date.now() - lastSkinUploadAt));
    const delay = Math.max(SKIN_DEBOUNCE_MS, cooldownLeft);
    setSkinSyncState(cooldownLeft > SKIN_DEBOUNCE_MS ? "cooldown" : "pending");
    scheduleSkinUploadFlush(delay);
  };

  const handleRemoveLocal = async (skin: LocalSkin) => {
    setBusy(`remove-${skin.hash}`);
    try {
      if (pendingSkinJob?.skin.hash === skin.hash) {
        if (skinUploadTimer !== undefined) {
          window.clearTimeout(skinUploadTimer);
          skinUploadTimer = undefined;
        }
        pendingSkinJob = null;
        setPendingSkinHash(null);
        setPendingSkinName(null);
        setSkinSyncState("idle");
      }
      await removeLocalSkin(skin.hash);
      if (activeOfflineSkin()?.hash === skin.hash) {
        setActiveOfflineSkin(null);
        setActiveSkinUrl(null);
        const v = variant() ?? offlineDummyVariant();
        if (viewer) {
          viewer.loadSkin(getDummySkinDataUrl(v), {
            model: v === "SLIM" ? "slim" : "default",
          });
        }
      }
      await refetchLocal();
    } catch (e) {
      showToast({ title: "Remove failed", message: String(e), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  const handleVariantSwitch = async (newVariant: SkinVariant) => {
    if (newVariant === variant()) return;

    if (isOfflineAccount()) {
      setVariant(newVariant);
      setOfflineDummyVariant(newVariant);
      if (!activeOfflineSkin()) {
        setActiveSkinUrl(null);
      }
      if (viewer) {
        const offSkin = activeOfflineSkin();
        if (offSkin) {
          try {
            viewer.loadSkin(offSkin.texture, {
              model: newVariant === "SLIM" ? "slim" : "default",
            });
          } catch (e) {
            console.error("Variant switch failed:", e);
          }
        } else {
          try {
            viewer.loadSkin(getDummySkinDataUrl(newVariant), {
              model: newVariant === "SLIM" ? "slim" : "default",
            });
          } catch (e) {
            console.error("Dummy variant switch failed:", e);
          }
        }
      }
      showToast({
        title: "Variant changed",
        message: newVariant === "SLIM" ? "Slim (3px arms)" : "Classic (4px arms)",
        type: "success",
        autoCloseMs: 2000,
      });
      return;
    }

    const p = profile();
    if (!p) return;
    const active = p.skins.find((s) => s.state === "ACTIVE") ?? p.skins[0];
    if (!active) return;

    setVariant(newVariant);
    setBusy("variant");
    try {
      // active.texture is already a base64 data URL; pass it directly without decoding and re-encoding.
      const updated = await uploadSkin(active.texture, newVariant, false);
      syncProfileToGlobals(updated, true);
      showToast({
        title: "Variant changed",
        message: newVariant === "SLIM" ? "Slim (3px arms)" : "Classic (4px arms)",
        type: "success",
        autoCloseMs: 2000,
      });
    } catch (e) {
      showToast({ title: "Variant switch failed", message: String(e), type: "error" });
      const p2 = profile();
      if (p2) {
        const act = p2.skins.find((s) => s.state === "ACTIVE") ?? p2.skins[0];
        if (act) setVariant(act.variant);
      }
    } finally {
      setBusy(null);
    }
  };

  const handleEquipCape = async (capeId: string | null) => {
    // Selecting a Mojang cape (or "No cape") clears any local custom cape
    // override and turns the in-game custom cape off, so the launcher selection
    // and what shows in-game stay in sync.
    if (ingameBusy()) return;
    setActiveCustomCapeId(null);
    if (ingameEnabled()) {
      try {
        await setIngameCapeEnabled(false);
        setIngameEnabled(false);
      } catch {
        // best-effort
      }
    }

    if (isOfflineAccount()) {
      viewer?.resetCape();
      setActiveCape(null);
      return;
    }

    if (isCapeOnCooldown()) {
      showToast({
        title: "Slow down",
        message: "Mojang rate-limits cape changes. Wait a moment between switches.",
        type: "info",
        autoCloseMs: 3000,
      });
      return;
    }
    setBusy(`cape-${capeId ?? "none"}`);
    try {
      if (capeId) await equipCape(capeId);
      else await unequipCape();
      const updatedProfile = await refetchProfile();
      await refreshActiveCape(updatedProfile);
      setCapeCooldownUntil(Date.now() + 3000);
    } catch (e) {
      showToast({ title: "Cape change failed", message: String(e), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  // ─── Custom capes ───

  const openNewCape = () => {
    setEditingCape(null);
    setShowCapeEditor(true);
  };

  const openEditCape = (cape: CustomCape) => {
    setEditingCape(cape);
    setShowCapeEditor(true);
  };

  const handleCapeSaved = async (cape: CustomCape) => {
    // Stop any running animator for this cape so a replaced image/GIF or new
    // transform immediately re-binds to the freshly seeded cache entry (0ms).
    if (animatorCapeId === cape.id) {
      stopCapeAnimation();
    }
    await refetchCustomCapes();
    // Saving equips the cape everywhere: show it on the model and (re)apply it
    // in-game from the just-saved transform, so a resolution / position / bg edit
    // takes effect in the game too — not only in the viewer.
    setActiveCustomCapeId(cape.id);
    setActiveCape({
      type: "custom",
      id: cape.id,
      texture: cape.texture,
      customCape: cape,
    });
    setIngameBusy(true);
    try {
      const { png, frameTimeMs } = await bakeForIngame(cape);
      await setIngameCape(cape.id, png, frameTimeMs);
      setIngameCapeId(cape.id);
      setIngameEnabled(true);
    } catch (e) {
      showToast({ title: "Couldn't apply cape in-game", message: String(e), type: "error" });
    } finally {
      setIngameBusy(false);
    }
  };

  const handleEquipCustomCape = async (id: string) => {
    if (ingameBusy()) return;
    // Clicking the active cape again unequips it (viewer + in-game), like
    // clicking an equipped cape to take it off.
    if (activeCustomCapeId() === id) {
      setActiveCustomCapeId(null);
      if (ingameEnabled()) {
        setIngameBusy(true);
        try {
          await setIngameCapeEnabled(false);
          setIngameEnabled(false);
          await refreshActiveCape(profile());
        } catch (e) {
          showToast({ title: "Couldn't remove in-game cape", message: String(e), type: "error" });
        } finally {
          setIngameBusy(false);
        }
      } else {
        await refreshActiveCape(profile());
      }
      return;
    }
    // Equip: show in the viewer immediately, then apply it in-game (bake +
    // store). On supported instances the cape appears in-game on next launch
    // (or live, if one is running).
    setActiveCustomCapeId(id);
    const cape = (customCapes() ?? []).find((c) => c.id === id);
    if (!cape) return;
    setActiveCape({
      type: "custom",
      id: cape.id,
      texture: cape.texture,
      customCape: cape,
    });
    setIngameBusy(true);
    try {
      const { png, frameTimeMs } = await bakeForIngame(cape);
      await setIngameCape(id, png, frameTimeMs);
      setIngameCapeId(id);
      setIngameEnabled(true);
      showToast({
        title: "Cape equipped",
        message: "Applies in-game on launch (Fabric on MC 26.x or 1.21.11).",
        type: "success",
        autoCloseMs: 3000,
      });
    } catch (e) {
      showToast({ title: "In-game cape failed", message: String(e), type: "error" });
    } finally {
      setIngameBusy(false);
    }
  };

  const handleRemoveCustomCape = async (id: string) => {
    setBusy(`ccape-${id}`);
    try {
      await removeCustomCape(id);
      invalidateCachedCape(id);
      if (activeCustomCapeId() === id) setActiveCustomCapeId(null);
      // If this cape was the in-game one, clear that too so it doesn't linger.
      if (ingameCapeId() === id) {
        try {
          await clearIngameCape();
        } catch {
          // best-effort
        }
        setIngameCapeId(null);
        setIngameEnabled(false);
      }
      await refetchCustomCapes();
      await refreshActiveCape(profile());
    } catch (e) {
      showToast({ title: "Remove failed", message: String(e), type: "error" });
    } finally {
      setBusy(null);
    }
  };

  // ─── In-game cape (companion mod) ───

  // Load the current in-game cape state once, and reflect it in the selection
  // so the dock shows the enabled cape as active (no "nothing selected but still
  // on" desync when re-entering the screen).
  onMount(async () => {
    if (ingameStateLoaded) return; // module-scope state persists across remounts
    try {
      const st = await getIngameCape();
      setIngameCapeId(st?.cape_id ?? null);
      setIngameEnabled(st?.enabled ?? false);
      if (st?.enabled && st.cape_id) setActiveCustomCapeId(st.cape_id);
      ingameStateLoaded = true;
    } catch {
      // Leave it off; retry on the next mount.
    }
  });

  /** Bake a custom cape into the mod's frame-strip layout and return IPC-ready bytes. */
  const bakeForIngame = async (cape: CustomCape) => {
    const handle = await acquireCapeHandle(cape.id, () => readCustomCapeSource(cape.id));
    try {
      const src = handle.asset.frameSrc;
      // Ensure progressive WebCodecs decoding has completed all frames before
      // baking the full vertical strip for the companion mod.
      await src.ready();
      const t = cape.transform;
      // Cap animated strips so a high-res, many-frame GIF doesn't decode to a
      // huge texture (OOM risk). Matches the editor's animated res ceiling.
      const res = src.frameCount > 1 ? Math.min(clampRes(t.res), ANIMATED_MAX_RES) : clampRes(t.res);
      const bake = bakeModCapeStrip(src, {
        dx: t.dx,
        dy: t.dy,
        scale: clampScale(t.scale),
        rot: clampRot(t.rot),
        bg: normalizeHex(t.bg, "#2b2740"),
        res,
        solid: t.solid ?? false,
      });
      return { png: bake.png, frameTimeMs: bake.frames > 1 ? bake.frameTimeMs : null };
    } finally {
      handle.release();
    }
  };

  // ─── Render ───

  return (
    <div class="screen-enter skins-screen">
      {/* Offline preview banner: informs user of local-only state and provides quick sign-in actions */}
      <Show when={isOfflineAccount()}>
        <div class="skins-offline-banner">
          <div class="skins-offline-banner-content">
            <span class="tag-offline">OFFLINE PREVIEW</span>
            <span class="skins-offline-banner-text">
              Skins & capes rendered locally on this device. Official multiplayer sync requires a Microsoft account.
            </span>
          </div>
          <div class="skins-offline-actions">
            <button
              class="skins-banner-btn skins-banner-btn--primary"
              onClick={handleStartLogin}
              disabled={loggingIn()}
            >
              <IconMicrosoft />
              <span>{loggingIn() ? "Signing in…" : "Sign in with Microsoft"}</span>
            </button>
            <button
              class="skins-banner-btn"
              onClick={() => setActiveScreen("account")}
            >
              <IconUser />
              <span>Manage Accounts</span>
            </button>
          </div>
        </div>
      </Show>

      {/* Hidden file picker driven by the Upload button. */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png"
        style="display:none"
        onChange={handleFileSelected}
      />

      <div class="locker-studio" classList={{ "zen-mode": zenMode() }}>
        {/* Full-Bleed Atmospheric 3D Stage (Starfield + Pedestal + 3D Character) */}
        <div class="locker-stage" ref={stageEl} onWheel={onStageWheel}>
          <canvas
            ref={particleCanvas}
            class="skins-particle-canvas"
            aria-hidden="true"
          />
          <canvas
            ref={viewerCanvas}
            class="skins-hero-canvas"
          />
        </div>

        {/* Top-Left Floating Identity & Arm Model HUD */}
        <div class="locker-hud-left locker-hud-hide">
          <div class="locker-glass-pill locker-identity-pill">
            <div class="locker-id-text">
              <div class="locker-id-name">{activeSkinName()}</div>
              <div class="locker-id-sub">
                {variant() === "SLIM" ? "Slim 3px" : "Classic 4px"} · {activeCapeName()}
                <Show when={skinSyncState() === "pending" || skinSyncState() === "cooldown"}>
                  {" · Saving…"}
                </Show>
                <Show when={skinSyncState() === "syncing"}>
                  {" · Syncing…"}
                </Show>
              </div>
            </div>
            <div class="segmented">
              <button
                type="button"
                class={`seg-btn ${variant() === "CLASSIC" ? "active" : ""}`}
                disabled={busy() !== null}
                onClick={() => handleVariantSwitch("CLASSIC")}
              >
                Classic
              </button>
              <button
                type="button"
                class={`seg-btn ${variant() === "SLIM" ? "active" : ""}`}
                disabled={busy() !== null}
                onClick={() => handleVariantSwitch("SLIM")}
              >
                Slim
              </button>
            </div>
          </div>
        </div>

        {/* Top-Right Floating Studio Controls & Zen Mode HUD */}
        <div class="locker-hud-right">
          <div class="locker-glass-pill locker-hud-hide">
            <div class="segmented">
              <button
                type="button"
                class={`seg-btn ${!showElytra() ? "active" : ""}`}
                onClick={() => setShowElytra(false)}
              >
                Cape
              </button>
              <button
                type="button"
                class={`seg-btn ${showElytra() ? "active" : ""}`}
                onClick={() => setShowElytra(true)}
              >
                Elytra
              </button>
            </div>

            <div class="locker-hud-sep" />

            <button
              type="button"
              class="btn btn--sm btn--icon tip-below"
              onClick={zoomOut}
              disabled={zoomLevel() <= ZOOM_MIN}
              data-tip="Zoom out"
              aria-label="Zoom out"
            >
              <IconMinus />
            </button>
            <button
              type="button"
              class="btn btn--sm btn--icon tip-below"
              onClick={zoomIn}
              disabled={zoomLevel() >= ZOOM_MAX}
              data-tip="Zoom in"
              aria-label="Zoom in"
            >
              <IconPlus />
            </button>
            <button
              type="button"
              class="btn btn--sm btn--icon tip-below"
              onClick={resetCamera}
              data-tip="Reset camera"
              aria-label="Reset camera"
            >
              <IconRotateCcw />
            </button>

            <div class="locker-hud-sep" />

            <button
              type="button"
              class="btn btn--sm btn--icon tip-below tip-right"
              onClick={handleRefresh}
              disabled={busy() !== null}
              data-tip="Refresh profile"
              aria-label="Refresh profile"
            >
              <IconReload class={busy() === "refresh" ? "icon-spin" : undefined} />
            </button>
            <button
              type="button"
              class="btn btn--sm tip-below tip-right"
              onClick={handleReset}
              disabled={busy() !== null}
              data-tip="Reset to default skin"
            >
              Reset Skin
            </button>
          </div>

          <div class="locker-glass-pill">
            <button
              type="button"
              class={`btn btn--sm ${zenMode() ? "btn--primary" : ""}`}
              onClick={() => setZenMode(!zenMode())}
            >
              {zenMode() ? <IconMinimize2 /> : <IconMaximize2 />}
              <span>{zenMode() ? "Exit Zen" : "Zen"}</span>
            </button>
          </div>
        </div>

        {/* Bottom Floating Smoked-Glass Wardrobe & Capes Locker Drawer */}
        <div
          class="locker-drawer locker-hud-hide"
          onPointerMove={onDrawerPointerMove}
          onPointerLeave={onDrawerPointerLeave}
        >
          <div class="locker-drawer-head">
            <div class="segmented">
              <button
                type="button"
                class={`seg-btn ${lockerTab() === "skins" ? "active" : ""}`}
                onClick={() => setLockerTab("skins")}
              >
                Wardrobe ({(localSkins() ?? []).length})
              </button>
              <button
                type="button"
                class={`seg-btn ${lockerTab() === "capes" ? "active" : ""}`}
                onClick={() => setLockerTab("capes")}
              >
                Capes &amp; Wings ({(profile()?.capes ?? []).length + (customCapes() ?? []).length})
              </button>
            </div>

            <div class="locker-drawer-actions">
              <Show when={lockerTab() === "skins"}>
                <Show when={!isOfflineAccount()}>
                  <button
                    type="button"
                    class="btn btn--sm tip-left"
                    data-tip="Sync history from Crafty.gg"
                    onClick={handleSyncHistory}
                    disabled={busy() !== null}
                  >
                    <IconReload class={busy() === "sync" ? "icon-spin" : undefined} />
                    <span>{busy() === "sync" ? "Syncing…" : "Sync"}</span>
                  </button>
                </Show>
                <button
                  type="button"
                  class="btn btn--primary btn--sm"
                  onClick={handleUpload}
                  disabled={busy() !== null}
                >
                  <IconUpload />
                  <span>{busy() === "upload" ? "Importing…" : "Import Skin"}</span>
                </button>
              </Show>

              <Show when={lockerTab() === "capes"}>
                <button
                  type="button"
                  class="btn btn--primary btn--sm"
                  onClick={openNewCape}
                  disabled={busy() !== null}
                >
                  <IconPlus />
                  <span>New Cape</span>
                </button>
              </Show>
            </div>
          </div>

          {/* Tab 1: Horizontal Skin Portrait Strip */}
          <Show when={lockerTab() === "skins"}>
            <Show
              when={(localSkins() ?? []).length > 0}
              fallback={
                <div class="locker-empty">
                  <span>No skins saved in your local wardrobe yet.</span>
                  <div class="locker-empty-actions">
                    <button
                      type="button"
                      class="btn btn--primary btn--sm"
                      onClick={handleUpload}
                      disabled={busy() !== null}
                    >
                      <IconUpload />
                      <span>Import Skin</span>
                    </button>
                    <Show when={!isOfflineAccount()}>
                      <button
                        type="button"
                        class="btn btn--sm"
                        onClick={handleSyncHistory}
                        disabled={busy() !== null}
                      >
                        <IconReload class={busy() === "sync" ? "icon-spin" : undefined} />
                        <span>Sync Previous Skins</span>
                      </button>
                    </Show>
                  </div>
                </div>
              }
            >
              <div class="locker-strip" onWheel={onStripWheel}>
                <For each={localSkins() ?? []}>
                  {(skin) => {
                    const isActive = () => {
                      if (isOfflineAccount()) {
                        return activeOfflineSkin()?.hash === skin.hash;
                      }
                      const pending = pendingSkinHash();
                      if (pending) return pending === skin.hash;
                      const p = profile();
                      const a = p?.skins.find((s) => s.state === "ACTIVE") ?? p?.skins[0];
                      return a?.texture === skin.texture || activeSkinUrl() === skin.texture;
                    };
                    return (
                      <div
                        class={`locker-card ${isActive() ? "active" : ""}`}
                        onClick={() => handleEquipLocal(skin)}
                      >
                        <button
                          type="button"
                          class="locker-card-action locker-card-del tip-below tip-right"
                          aria-label={`Delete ${skin.name}`}
                          data-tip="Delete"
                          disabled={busy() !== null}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveLocal(skin);
                          }}
                        >
                          <IconTrash2 />
                        </button>
                        <div class="locker-card-thumb">
                          <SkinAvatar
                            texture={skin.texture}
                            variant={skin.variant as "CLASSIC" | "SLIM" | "Unknown"}
                            size={54}
                          />
                        </div>
                        <div class="locker-card-name">{skin.name}</div>
                        <div class="locker-card-sub">
                          {isActive() ? "Active" : (skin.variant === "SLIM" ? "Slim 3px" : "Classic 4px")}
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </Show>

          {/* Tab 2: Horizontal Capes & Wings Strip (Mojang + Custom Companion Capes) */}
          <Show when={lockerTab() === "capes"}>
            <div class="locker-strip" onWheel={onStripWheel}>
              {/* No Cape */}
              <div
                class={`locker-card ${!activeCustomCapeId() && !profile()?.capes.some((c) => c.state === "ACTIVE") ? "active" : ""}`}
                onClick={() => {
                  if (busy() === null) handleEquipCape(null);
                }}
              >
                <div class="locker-cape-thumb locker-cape-thumb--none">
                  <IconX />
                </div>
                <div class="locker-card-name">None</div>
                <div class="locker-card-sub">No Cape</div>
              </div>

              {/* Official Mojang Capes */}
              <For each={profile()?.capes ?? []}>
                {(cape) => {
                  const isEquipped = () => !activeCustomCapeId() && cape.state === "ACTIVE";
                  return (
                    <div
                      class={`locker-card ${isEquipped() ? "active" : ""}`}
                      onClick={() => {
                        if (busy() === null) handleEquipCape(cape.id);
                      }}
                    >
                      <div class="locker-cape-thumb">
                        <CapeChipThumb texture={cape.texture} withElytra={true} />
                      </div>
                      <div class="locker-card-name">{cape.alias}</div>
                      <div class="locker-card-sub">{isEquipped() ? "Equipped" : "Mojang"}</div>
                    </div>
                  );
                }}
              </For>

              {/* Companion Custom Capes */}
              <For each={customCapes() ?? []}>
                {(cape) => {
                  const isEquipped = () => activeCustomCapeId() === cape.id;
                  return (
                    <div
                      class={`locker-card ${isEquipped() ? "active" : ""}`}
                      onClick={() => {
                        if (busy() === null && !ingameBusy()) {
                          handleEquipCustomCape(cape.id);
                        }
                      }}
                    >
                      <div class="locker-card-hover-tools" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          class="locker-card-action tip-below tip-right"
                          aria-label={`Edit ${cape.name}`}
                          data-tip="Edit cape"
                          disabled={busy() !== null}
                          onClick={() => openEditCape(cape)}
                        >
                          <IconEdit />
                        </button>
                        <button
                          type="button"
                          class="locker-card-action locker-card-del tip-below tip-right"
                          aria-label={`Delete ${cape.name}`}
                          data-tip="Delete cape"
                          disabled={busy() !== null}
                          onClick={() => handleRemoveCustomCape(cape.id)}
                        >
                          <IconTrash2 />
                        </button>
                      </div>
                      <div class="locker-cape-thumb">
                        <CapeChipThumb texture={cape.texture} />
                      </div>
                      <div class="locker-card-name">{cape.name}</div>
                      <div class="locker-card-sub">
                        {cape.transform?.animated ? "Animated · " : ""}
                        {isEquipped() ? "Equipped" : "Companion"}
                      </div>
                    </div>
                  );
                }}
              </For>

              {/* Add Custom Cape Tile */}
              <div
                class="locker-card locker-card--add"
                onClick={() => {
                  if (busy() === null) openNewCape();
                }}
              >
                <div class="locker-add-icon">
                  <IconPlus />
                </div>
                <div class="locker-card-name">Custom Cape</div>
                <div class="locker-card-sub">Companion</div>
              </div>
            </div>
          </Show>
        </div>
      </div>

        <Show when={showCapeEditor()}>
          <CustomCapeEditor
            editing={editingCape()}
            skinTexture={activeSkinTexture()}
            onClose={() => setShowCapeEditor(false)}
            onSaved={handleCapeSaved}
          />
        </Show>
    </div>
  );
};

export default Skins;
