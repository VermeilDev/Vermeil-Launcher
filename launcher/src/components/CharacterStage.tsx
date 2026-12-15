// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createEffect, onCleanup, onMount } from "solid-js";
import { SkinViewer, IdleAnimation } from "skinview3d";
import {
  gameRunning,
  activeSkinUrl,
  activeOfflineSkin,
  getDummySkinDataUrl,
  offlineDummyVariant,
  account,
  activeCape,
} from "../App";
import { getSkinProfile, readCustomCapeSource, type CustomCape } from "../ipc/commands";
import {
  CapeAnimator,
  CapeCacheHandle,
  acquireCapeHandle,
  peekCapeHandle,
  clampRes,
  clampScale,
  clampRot,
} from "../lib/cape";
import { normalizeHex } from "../lib/color";

export type CharacterLookTarget =
  | "idle"
  | "top-left"
  | "mid-left"
  | "bottom-left"
  | "top-right"
  | "mid-right"
  | "bottom-right";

interface Props {
  skinUrl?: string | null;
  capeUrl?: string | null;
  lookTarget?: CharacterLookTarget;
  /** Resting body yaw in radians (default: -0.26, angled slightly left). */
  baseYaw?: number;
  class?: string;
}

const CharacterStage: Component<Props> = (props) => {
  let canvasRef: HTMLCanvasElement | undefined;
  let containerRef: HTMLDivElement | undefined;
  let viewer: SkinViewer | undefined;
  const [viewerReady, setViewerReady] = createSignal(false);
  const [pageHidden, setPageHidden] = createSignal(
    typeof document !== "undefined" ? document.hidden : false
  );
  const [windowActive, setWindowActive] = createSignal(
    typeof document !== "undefined" ? document.hasFocus() : true
  );
  let capeAnimator: CapeAnimator | undefined;
  let capeHandle: CapeCacheHandle | null = null;
  let animatorCapeId: string | null = null;

  const ensureAnimator = (): CapeAnimator => {
    if (!capeAnimator && viewer) {
      capeAnimator = new CapeAnimator(viewer, () => {
        const cape = activeCape();
        const t = cape?.customCape?.transform;
        return {
          dx: t?.dx ?? 0,
          dy: t?.dy ?? 0,
          scale: clampScale(t?.scale),
          rot: clampRot(t?.rot),
          bg: normalizeHex(t?.bg, "#2b2740"),
          res: clampRes(t?.res),
          solid: t?.solid ?? false,
          elytra: false,
        };
      });
    }
    return capeAnimator!;
  };

  const startCapeAnimation = async (cape: CustomCape) => {
    animatorCapeId = cape.id;
    // Fast path: already decoded in the shared cape cache → paint synchronously on frame 0 (0ms).
    const hit = peekCapeHandle(cape.id);
    if (hit) {
      capeHandle?.release();
      capeHandle = hit;
      ensureAnimator().startWithSource(hit.asset.frameSrc, false);
      return;
    }

    // Cold path: immediately show the baked poster PNG so the character is never capeless
    // while the source image fetches and decodes frame 0.
    try {
      const r = viewer?.loadCape(cape.texture, { backEquipment: "cape" }) as
        | Promise<unknown>
        | undefined;
      if (r && typeof r.then === "function") r.catch(() => {});
    } catch {}

    try {
      const handle = await acquireCapeHandle(cape.id, () => readCustomCapeSource(cape.id));
      if (animatorCapeId !== cape.id || !viewer) {
        handle.release();
        return;
      }
      capeHandle?.release();
      capeHandle = handle;
      ensureAnimator().startWithSource(handle.asset.frameSrc, false);
    } catch (e) {
      console.error("CharacterStage animated cape failed, falling back to static frame:", e);
      try {
        viewer?.loadCape(cape.texture, { backEquipment: "cape" });
      } catch {}
    }
  };

  const stopCapeAnimation = () => {
    capeAnimator?.stop();
    capeHandle?.release();
    capeHandle = null;
    animatorCapeId = null;
  };

  const loadActiveCape = () => {
    if (!viewer) return;
    const propCape = props.capeUrl;
    const currentActiveCape = activeCape();

    // 1. Explicit prop override takes priority
    if (propCape !== undefined) {
      stopCapeAnimation();
      if (propCape) {
        viewer.loadCape(propCape, { backEquipment: "cape" }).catch((e) => {
          console.error("CharacterStage prop cape load failed:", e);
        });
      } else {
        viewer.resetCape();
      }
      return;
    }

    // 2. Global active cape
    if (currentActiveCape) {
      if (
        currentActiveCape.type === "custom" &&
        currentActiveCape.customCape?.transform.animated
      ) {
        if (animatorCapeId !== currentActiveCape.id) {
          stopCapeAnimation();
          startCapeAnimation(currentActiveCape.customCape);
        }
        return;
      }

      stopCapeAnimation();
      viewer.loadCape(currentActiveCape.texture, { backEquipment: "cape" }).catch((e) => {
        console.error("CharacterStage cape load failed:", e);
      });
      return;
    }

    // 3. Neither prop nor active cape set
    stopCapeAnimation();
    viewer.resetCape();
  };

  const computeCanvasSize = () => {
    if (!viewer || !containerRef) return;
    const rect = containerRef.getBoundingClientRect();
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (w > 0 && h > 0) {
      viewer.setSize(w, h);
    }
  };

  const loadActiveSkin = () => {
    if (!viewer) return;
    const acc = account();
    const globalSkin = activeSkinUrl();
    const propSkin = props.skinUrl;

    if (acc && !acc.is_offline) {
      if (propSkin || globalSkin) {
        viewer.loadSkin(propSkin || globalSkin!, { model: "auto-detect" }).catch(() => {});
      } else {
        // Fallback fetch if not yet populated
        getSkinProfile().then((p) => {
          const active = p.skins.find((s) => s.state === "ACTIVE") ?? p.skins[0];
          if (active && viewer) {
            viewer.loadSkin(active.texture, {
              model: active.variant === "SLIM" ? "slim" : "default",
            }).catch(() => {});
          }
        }).catch(() => {
          if (viewer) {
            viewer.loadSkin(getDummySkinDataUrl(offlineDummyVariant()), { model: "default" }).catch(() => {});
          }
        });
      }
    } else {
      const offSkin = activeOfflineSkin();
      if (offSkin) {
        viewer.loadSkin(offSkin.texture, { model: offSkin.variant === "SLIM" ? "slim" : "default" }).catch(() => {});
      } else {
        const v = offlineDummyVariant();
        viewer.loadSkin(getDummySkinDataUrl(v), { model: v === "SLIM" ? "slim" : "default" }).catch(() => {});
      }
    }
  };

  onMount(() => {
    if (!canvasRef || !containerRef) return;

    const rect = containerRef.getBoundingClientRect();
    const width = Math.max(200, Math.round(rect.width || 340));
    const height = Math.max(200, Math.round(rect.height || 250));

    viewer = new SkinViewer({
      canvas: canvasRef,
      width,
      height,
      skin: undefined,
      enableControls: false,
    });

    viewer.controls.enabled = false;
    viewer.controls.enableZoom = false;
    viewer.controls.enablePan = false;
    viewer.controls.enableRotate = false;

    // Portrait telephoto FOV (36°) with full-body close framing (head to boots, zero clipping).
    viewer.fov = 36;
    viewer.zoom = 0.90;

    // Match the Home hero 3D floor grid's elevated camera angle (~8° downward gaze)
    // so the standing character and receding floor plane share the exact same 3D perspective.
    const camDist = viewer.camera.position.length();
    const camPitch = 0.14;
    viewer.camera.position.set(
      0,
      Math.sin(camPitch) * camDist,
      Math.cos(camPitch) * camDist,
    );
    viewer.camera.lookAt(0, 0, 0);

    // Gentle key-light offset gives crisp 3D depth across the 3/4 face & shoulders.
    viewer.globalLight.intensity = 2.45;
    viewer.cameraLight.intensity = 1.05;
    viewer.cameraLight.position.set(10, 12, 16);

    const baseBodyYaw = props.baseYaw ?? -0.26;
    const idleHeadYaw = baseBodyYaw < 0 ? 0.14 : baseBodyYaw > 0 ? -0.14 : 0;
    let curYaw = idleHeadYaw;
    let curPitch = -0.02;
    let curBodyOffset = 0;
    let velYaw = 0;
    let velPitch = 0;
    let velBody = 0;
    let lastNow = performance.now();
    const STIFFNESS = 64;
    const DAMPING = 2 * Math.sqrt(STIFFNESS);

    // Continuous idle breathing + critically-damped spring head-tracking.
    // NOTE: Setting `viewer.animation` resets `playerObject.position` and `playerObject.rotation`
    // to (0,0,0), so framing offsets MUST live on `playerWrapper` instead.
    const idle = new IdleAnimation();
    idle.addAnimation((player, progress) => {
      const now = performance.now();
      const dt = Math.min(Math.max((now - lastNow) / 1000, 0), 0.05);
      lastNow = now;
      const breath = Math.sin(progress * 1.4);

      const target = props.lookTarget ?? "idle";
      let goalYaw = idleHeadYaw + Math.sin(progress * 0.7) * 0.035;
      let goalPitch = -0.02 + breath * 0.015;
      let goalBodyOffset = 0;

      if (target === "top-left") {
        goalYaw = -0.36;
        goalPitch = -0.02;
        goalBodyOffset = -0.07;
      } else if (target === "mid-left") {
        goalYaw = -0.38;
        goalPitch = 0.16;
        goalBodyOffset = -0.08;
      } else if (target === "bottom-left") {
        goalYaw = -0.34;
        goalPitch = 0.32;
        goalBodyOffset = -0.06;
      } else if (target === "top-right") {
        goalYaw = 0.32;
        goalPitch = -0.04;
        goalBodyOffset = 0.06;
      } else if (target === "mid-right") {
        goalYaw = 0.35;
        goalPitch = 0.10;
        goalBodyOffset = 0.07;
      } else if (target === "bottom-right") {
        goalYaw = 0.32;
        goalPitch = 0.24;
        goalBodyOffset = 0.06;
      }

      if (dt > 0) {
        velYaw += (STIFFNESS * (goalYaw - curYaw) - DAMPING * velYaw) * dt;
        velPitch += (STIFFNESS * (goalPitch - curPitch) - DAMPING * velPitch) * dt;
        velBody += (STIFFNESS * (goalBodyOffset - curBodyOffset) - DAMPING * velBody) * dt;
        curYaw += velYaw * dt;
        curPitch += velPitch * dt;
        curBodyOffset += velBody * dt;
      }

      player.skin.head.rotation.y = curYaw;
      player.skin.head.rotation.x = curPitch;
      player.skin.leftArm.rotation.x = 0.08 + breath * 0.02;
      player.skin.rightArm.rotation.x = -0.09 - breath * 0.02;

      if (viewer) {
        viewer.playerWrapper.rotation.y = baseBodyYaw + curBodyOffset;
      }
    });
    viewer.animation = idle;

    // Full-body framing on playerWrapper (immune to animation resets):
    // Skin spans y = -16 (feet) to +16.5 (outer head layer). Centered at y = 0.2
    // keeps clean headroom above tall hats and full boots resting cleanly on the floor.
    viewer.playerWrapper.position.y = 0.2;
    viewer.playerWrapper.rotation.y = baseBodyYaw;

    computeCanvasSize();
    const ro = new ResizeObserver(computeCanvasSize);
    ro.observe(containerRef);

    setViewerReady(true);
    loadActiveSkin();
    loadActiveCape();

    const onVisChange = () => setPageHidden(document.hidden);
    const onFocus = () => setWindowActive(true);
    const onBlur = () => setWindowActive(false);
    const onPointerEnter = () => setWindowActive(true);
    const onPointerLeave = () => {
      if (!document.hasFocus()) setWindowActive(false);
    };
    document.addEventListener("visibilitychange", onVisChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.documentElement.addEventListener("pointerenter", onPointerEnter);
    document.documentElement.addEventListener("pointerleave", onPointerLeave);

    onCleanup(() => {
      document.removeEventListener("visibilitychange", onVisChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.documentElement.removeEventListener("pointerenter", onPointerEnter);
      document.documentElement.removeEventListener("pointerleave", onPointerLeave);
      ro.disconnect();
      stopCapeAnimation();
      capeAnimator = undefined;
      viewer?.dispose();
      viewer = undefined;
    });
  });

  // Re-load skin when reactive dependencies change
  createEffect(() => {
    if (!viewerReady()) return;
    account();
    activeSkinUrl();
    activeOfflineSkin();
    offlineDummyVariant();
    void props.skinUrl;
    loadActiveSkin();
  });

  // Re-load cape when reactive dependencies change
  createEffect(() => {
    if (!viewerReady()) return;
    activeCape();
    void props.capeUrl;
    loadActiveCape();
  });

  // Pause render loop and cape animator only when hidden or unfocused during gameplay,
  // so hovering/interacting with Vermeil while a game runs keeps head tracking alive.
  createEffect(() => {
    if (!viewerReady() || !viewer) return;
    const shouldPause = pageHidden() || (gameRunning() && !windowActive());
    if (viewer.animation) {
      viewer.animation.paused = shouldPause;
    }
    capeAnimator?.setPaused(shouldPause);
    if (!shouldPause) {
      const cape = activeCape();
      if (cape?.type === "custom" && cape.customCape?.transform?.animated && animatorCapeId !== cape.id) {
        startCapeAnimation(cape.customCape);
      }
    }
  });

  return (
    <div
      ref={containerRef}
      class={`character-stage-container ${props.class ?? ""}`}
      aria-label="Player character preview"
    >
      <canvas ref={canvasRef} class="character-stage-canvas" />
    </div>
  );
};

export default CharacterStage;
