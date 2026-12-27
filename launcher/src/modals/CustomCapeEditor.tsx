// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createEffect, onMount, onCleanup, Show } from "solid-js";
import { SkinViewer } from "skinview3d";
import { saveCustomCape, readCustomCapeSource, CustomCape, CapeTransform } from "../ipc/commands";
import { showToast } from "../App";
import Dropdown from "../components/Dropdown";
import ColorPicker from "../components/ColorPicker";
import { normalizeHex } from "../lib/color";
import { IconRotate, IconUpload, IconCheck } from "../components/Icons";
import {
  PANEL,
  clampRes,
  clampScale,
  clampRot,
  computeBaseFit,
  bakeCape,
  drawPlacedImage,
  FrameSource,
  CapeCacheHandle,
  peekCapeHandle,
  acquireCapeHandle,
  seedCachedCape,
  invalidateCachedCape,
  ANIMATED_MAX_RES,
  SCALE_STEPS,
  posToScale,
  scaleToPos,
  snapAngle,
  uploadCapeCanvas,
} from "../lib/cape";

/**
 * Custom cape editor — a local, display-only cape designer.
 *
 * The user uploads a static image and positions/scales it onto the cape's
 * visible back panel. The result is baked into a standard 64×32 Minecraft
 * cape texture and stored in the per-account cape library; it's never sent to
 * Mojang (their API rejects arbitrary cape textures), so this lives purely in
 * our 3D viewer.
 *
 * ## Geometry
 *
 * skinview3d's `CapeObject` maps the cape box from a 64×32 atlas, and the
 * `PlayerObject` attaches it with `rotation.y = Math.PI`. After that flip, the
 * face an observer sees when looking at the player's back is the box's local
 * +z ("front") face, which `setCapeUVs(0,0,10,16,1)` places at texture rect
 * `(1, 1)` size `10×16` — the same rect Minecraft itself uses for the visible
 * cape art. That rect — `PANEL` below — is where the uploaded image lands.
 * The rest of the cape footprint (`0,0 → 22,17`) is filled with a solid
 * background colour so no cape face renders transparent.
 *
 * ## Transform
 *
 * Position/scale are tracked in panel-texel space (the panel is 10×16), so the
 * 2D workspace and the baked texture use identical maths — the workspace just
 * multiplies everything by `DISP` for display. `dw/dh` come from a contain-fit
 * baseline (`baseDw/baseDh`, derived from the image aspect) times `scale`.
 */

// Display magnification for the 2D workspace. The workspace shows the cape as
// an unfolded cross-net — the front panel plus the 1-texel side/top/bottom
// faces around it (12×18 texels) — so 20px keeps it compact and balanced with
// the 3D preview beside it.
const DISP = 19;
// Bake-resolution choices: multiplier of the 64×32 atlas → baked texture size.
// 1× is the classic pixelated cape; 32× (2048×1024) is the sharpest the
// backend accepts. skinview3d renders whatever resolution we hand it.
const RES_OPTIONS = [
  { value: "1", label: "Standard — 64×32" },
  { value: "2", label: "128×64" },
  { value: "4", label: "256×128" },
  { value: "8", label: "512×256" },
  { value: "16", label: "HD — 1024×512" },
  { value: "32", label: "Max HD — 2048×1024" },
];
const DEFAULT_BG = "#2b2740";

/** Readout for the scale slider: 0.85×, 2.4×, 12× — no trailing zeros. */
const fmtScale = (s: number) =>
  s < 10 ? s.toFixed(2).replace(/\.?0+$/, "") : String(Math.round(s));

interface Props {
  /** Existing cape to re-edit, or null/undefined to create a new one. */
  editing?: CustomCape | null;
  /** Active skin texture (data URL) so the 3D preview shows the user's body. */
  skinTexture?: string;
  onClose: () => void;
  onSaved: (cape: CustomCape) => void;
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const b64 = dataUrl.split(",")[1] ?? "";
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

/** A 1×1 PNG of `color`. Solid capes have no uploaded image, but the backend
 *  stores a source for round-tripping — re-edit reads the colour from the
 *  transform, so this is just a valid placeholder. */
function makeSolidSourcePng(color: string): Uint8Array {
  const c = document.createElement("canvas");
  c.width = 1;
  c.height = 1;
  const ctx = c.getContext("2d");
  if (ctx) {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
  }
  return dataUrlToBytes(c.toDataURL("image/png"));
}

const CustomCapeEditor: Component<Props> = (props) => {
  const isEditingImage = Boolean(props.editing && !props.editing.transform.solid);
  const [name, setName] = createSignal(props.editing?.name ?? "Custom Cape");
  // Normalized on load: a stored transform is an opaque blob to the backend, and
  // canvas `fillStyle` silently ignores an invalid colour (keeping whatever was
  // set before) rather than erroring, so a bad value would be hard to trace.
  const [bg, setBg] = createSignal<string>(normalizeHex(props.editing?.transform.bg, DEFAULT_BG));
  // Cape type: a solid colour fill, or an uploaded image/animation. Solid capes
  // are just `bg` with no image (the editor hides the image controls).
  const [solid, setSolid] = createSignal<boolean>(props.editing?.transform.solid ?? false);
  const [scale, setScale] = createSignal<number>(clampScale(props.editing?.transform.scale));
  // Clockwise rotation of the placed image, in degrees.
  const [rot, setRot] = createSignal<number>(clampRot(props.editing?.transform.rot));
  const [res, setRes] = createSignal<number>(clampRes(props.editing?.transform.res));
  const [hasImage, setHasImage] = createSignal(isEditingImage);
  const [sourceReady, setSourceReady] = createSignal(!isEditingImage);
  const [saving, setSaving] = createSignal(false);
  // Whether the loaded source is an animated GIF / APNG / WebP — drives a live
  // frame loop instead of a one-shot bake.
  const [isAnimated, setIsAnimated] = createSignal(
    Boolean(isEditingImage && props.editing?.transform.animated),
  );

  // Animated capes are capped at ANIMATED_MAX_RES to bound the decoded texture
  // size (memory). Only offer the allowed multipliers for animated sources, and
  // clamp a higher saved/selected value down — so the preview never shows a
  // resolution the game won't actually use.
  const resChoices = () =>
    isAnimated() ? RES_OPTIONS.filter((o) => parseInt(o.value, 10) <= ANIMATED_MAX_RES) : RES_OPTIONS;
  createEffect(() => {
    if (isAnimated() && res() > ANIMATED_MAX_RES) {
      setRes(ANIMATED_MAX_RES);
      refresh();
    }
  });

  // Image position offset within the panel, in panel-texel units.
  let dx = props.editing?.transform.dx ?? 0;
  let dy = props.editing?.transform.dy ?? 0;
  // Contain-fit baseline draw size (recomputed whenever an image loads).
  let baseDw = PANEL.w;
  let baseDh = PANEL.h;

  let frameSrc: FrameSource | null = null;
  let capeHandle: CapeCacheHandle | null = null;
  let ownsFrameSrc = false;
  let sourceUrl: string | null = null;
  let sourceBytes: Uint8Array | null = null;
  let sourceMime = "image/png";
  let disposed = false;

  let workspaceCanvas: HTMLCanvasElement | undefined;
  let previewCanvas: HTMLCanvasElement | undefined;
  let fileInput: HTMLInputElement | undefined;
  let viewer: SkinViewer | undefined;
  // Reused offscreen canvas for the HD bake — avoids allocating one per drag
  // frame. Uploaded in-place via uploadCapeCanvas so WebGL never reallocates
  // the Three.js texture on every tick.
  let bakeCanvas: HTMLCanvasElement | undefined;
  let cachedAccent = "#8270f5";
  let lastAnimFrame: CanvasImageSource | null = null;

  // ─── Compositing ───

  /** Bake the full cape texture into the reused offscreen canvas via the shared
   *  compositor. Returns the canvas, or null when no image is loaded yet. */
  const bakeCapeCanvas = (): HTMLCanvasElement | null => {
    if (!frameSrc && !solid()) return null;
    const c = bakeCanvas ?? (bakeCanvas = document.createElement("canvas"));
    bakeCape(c, solid() ? null : frameSrc!.current(), frameSrc?.width ?? 1, frameSrc?.height ?? 1, {
      dx,
      dy,
      scale: scale(),
      rot: rot(),
      bg: bg(),
      res: res(),
      solid: solid(),
    });
    return c;
  };

  /** Push the freshly-baked cape into the 3D preview in place (zero texture reallocation). */
  const updatePreview = () => {
    if (!viewer) return;
    const cv = bakeCapeCanvas();
    if (!cv) {
      viewer.resetCape();
      return;
    }
    try {
      uploadCapeCanvas(viewer as any, cv, "cape");
    } catch (e) {
      console.error("Cape preview failed:", e);
    }
  };
  // The workspace shows the cape unfolded as a cross-net: the front panel in
  // the centre, with the 1-texel side/top/bottom faces around it. Because
  // those faces sit adjacent to the front here, a single continuous image draw
  // (at the front's position, offset by the net's 1-texel border) previews
  // exactly how the art wraps onto each face in the bake. The corners and the
  // inner/back face aren't part of the net — they stay background.
  const NET_W = PANEL.w + 2; // left + front + right  = 12
  const NET_H = PANEL.h + 2; // top  + front + bottom = 18
  const FX = 1; // front-panel offset within the net, in texels
  const FY = 1;

  const redrawWorkspace = () => {
    const cv = workspaceCanvas;
    if (!cv) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    const W = NET_W * DISP;
    const H = NET_H * DISP;
    ctx.clearRect(0, 0, W, H);

    // The cross shape: a full-width band for left+front+right, plus the top and
    // bottom strips above/below the front. Used for both the bg fill and the
    // image clip so only the real faces are painted (corners stay transparent).
    const crossPath = () => {
      ctx.beginPath();
      ctx.rect(0, FY * DISP, NET_W * DISP, PANEL.h * DISP); // left+front+right band
      ctx.rect(FX * DISP, 0, PANEL.w * DISP, FY * DISP); // top strip
      ctx.rect(FX * DISP, (FY + PANEL.h) * DISP, PANEL.w * DISP, DISP); // bottom strip
    };

    // Background fill across the cross.
    ctx.save();
    crossPath();
    ctx.clip();
    ctx.fillStyle = bg();
    ctx.fillRect(0, 0, W, H);

    // Positioned image — drawn once at the front's position (shifted by the
    // net border). The clip keeps it inside the cross; the edge faces show the
    // image's continuation past the front, matching the baked cape.
    if (frameSrc) {
      const dw = baseDw * scale() * DISP;
      const dh = baseDh * scale() * DISP;
      drawPlacedImage(
        ctx,
        frameSrc.current(),
        (FX + dx) * DISP,
        (FY + dy) * DISP,
        dw,
        dh,
        rot(),
      );
    }
    ctx.restore();

    // Guide grid — single batched path (one stroke call instead of 32).
    ctx.strokeStyle = "rgba(255,255,255,0.09)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let gx = 0; gx <= NET_W; gx++) {
      ctx.moveTo(gx * DISP + 0.5, 0);
      ctx.lineTo(gx * DISP + 0.5, H);
    }
    for (let gy = 0; gy <= NET_H; gy++) {
      ctx.moveTo(0, gy * DISP + 0.5);
      ctx.lineTo(W, gy * DISP + 0.5);
    }
    ctx.stroke();

    // Outline the front panel so it's clear which region is the visible face
    // vs the thin wrap edges around it.
    ctx.strokeStyle = cachedAccent;
    ctx.lineWidth = 2;
    ctx.strokeRect(FX * DISP, FY * DISP, PANEL.w * DISP, PANEL.h * DISP);
  };

  const refresh = () => {
    lastAnimFrame = frameSrc ? frameSrc.current() : null;
    redrawWorkspace(); // cheap — keep immediate so dragging feels live
    schedulePreview(); // coalesce GPU upload to one/frame
  };

  // Coalesce preview GPU uploads to at most one per animation frame.
  let previewRaf = 0;
  const schedulePreview = () => {
    if (previewRaf) return;
    previewRaf = requestAnimationFrame(() => {
      previewRaf = 0;
      updatePreview();
    });
  };

  // Animation loop for animated sources (GIF / APNG / WebP). Skips both
  // canvas redraw and GPU upload whenever the source frame hasn't advanced.
  let animRaf = 0;
  let animLast = 0;
  const ANIM_FPS = 24;
  const animTick = (ts: number) => {
    animRaf = requestAnimationFrame(animTick);
    if (ts - animLast < 1000 / ANIM_FPS) return;
    animLast = ts;
    if (!frameSrc || solid()) return;
    const cur = frameSrc.current();
    if (cur === lastAnimFrame) return;
    lastAnimFrame = cur;
    redrawWorkspace();
    updatePreview();
  };
  const startAnim = () => {
    if (!animRaf) animRaf = requestAnimationFrame(animTick);
  };
  const stopAnim = () => {
    if (animRaf) {
      cancelAnimationFrame(animRaf);
      animRaf = 0;
    }
  };

  // ─── Upload ───

  const handleUploadClick = () => fileInput?.click();

  const releaseCurrentSource = () => {
    if (capeHandle) {
      capeHandle.release();
      capeHandle = null;
    } else if (ownsFrameSrc) {
      frameSrc?.dispose();
    }
    frameSrc = null;
    ownsFrameSrc = false;
  };

  const attachFrameSource = (src: FrameSource) => {
    frameSrc = src;
    const fit = computeBaseFit(src.width, src.height);
    baseDw = fit.baseDw;
    baseDh = fit.baseDh;
  };

  const loadImageFromDataUrl = async (dataUrl: string): Promise<void> => {
    // FrameSource decodes animated formats into discrete frames (reliable on
    // WebView2) or wraps a still image. Release any previous source first.
    const next = await FrameSource.load(dataUrl);
    if (disposed) {
      next.dispose();
      return;
    }
    releaseCurrentSource();
    ownsFrameSrc = true;
    attachFrameSource(next);
  };

  const handleFileSelected = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const nextBytes = new Uint8Array(buf);
      const nextMime = file.type || "image/png";
      const reader = new FileReader();
      const dataUrl: string = await new Promise((res, rej) => {
        reader.onload = () => res(reader.result as string);
        reader.onerror = () => rej(new Error("File read failed"));
        reader.readAsDataURL(file);
      });
      await loadImageFromDataUrl(dataUrl);
      if (disposed) return;
      sourceUrl = dataUrl;
      sourceBytes = nextBytes;
      sourceMime = nextMime;
      // Reset position/scale to a centred fit for the new image.
      dx = (PANEL.w - baseDw) / 2;
      dy = (PANEL.h - baseDh) / 2;
      setScale(1);
      setRot(0);
      setHasImage(true);
      setSourceReady(true);
      // Drive a live frame loop for animated sources; a static one bakes once.
      const animated = frameSrc?.animated ?? false;
      setIsAnimated(animated);
      if (animated) startAnim();
      else stopAnim();
      if (!name().trim() || name() === "Custom Cape") {
        const stem = file.name.replace(/\.[^.]+$/, "");
        if (stem) setName(stem);
      }
      refresh();
    } catch (err) {
      showToast({ title: "Couldn't load image", message: String(err), type: "error" });
    }
  };

  // ─── Drag to position ───

  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  const onPointerMove = (e: PointerEvent) => {
    if (!dragging) return;
    dx += (e.clientX - lastX) / DISP;
    dy += (e.clientY - lastY) / DISP;
    lastX = e.clientX;
    lastY = e.clientY;
    refresh();
  };

  const onPointerUp = () => {
    dragging = false;
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
  };

  const onWorkspacePointerDown = (e: PointerEvent) => {
    if (!frameSrc) return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  };

  const onWorkspaceWheel = (e: WheelEvent) => {
    if (!frameSrc) return;
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.08 : -0.08;
    handleScale(clampScale(scale() + step));
  };

  const handleScale = (v: number) => {
    setScale(v);
    refresh();
  };

  const handleRot = (v: number) => {
    setRot(clampRot(v));
    refresh();
  };

  /** Quarter-turn step — the common case (uprighting a portrait/landscape
   *  source) is fiddly to hit by dragging a 0–359 slider. */
  const rotateQuarter = () => handleRot(rot() + 90);

  const handleBg = (v: string) => {
    setBg(v);
    refresh();
  };

  /** Switch between a solid-colour cape and an image/animated cape. */
  const setMode = (asSolid: boolean) => {
    setSolid(asSolid);
    refresh();
  };

  const handleRes = (v: string) => {
    const n = parseInt(v, 10);
    if (!Number.isNaN(n)) {
      setRes(n);
      refresh();
    }
  };

  const handleCenter = () => {
    if (!frameSrc) return;
    dx = (PANEL.w - baseDw * scale()) / 2;
    dy = (PANEL.h - baseDh * scale()) / 2;
    refresh();
  };

  // ─── Save ───

  const handleSave = async () => {
    if (!solid() && (!frameSrc || (!sourceBytes && !sourceUrl))) {
      showToast({ title: "Add an image first", type: "info" });
      return;
    }
    const cv = bakeCapeCanvas();
    if (!cv) {
      showToast({ title: "Couldn't render cape", type: "error" });
      return;
    }
    const baked = cv.toDataURL("image/png");
    // Decode raw source bytes lazily on Save (never on modal open) so opening
    // Cape Studio stays instantaneous even for multi-megabyte GIFs.
    let resolvedSourceBytes = sourceBytes;
    if (!solid() && !resolvedSourceBytes && sourceUrl) {
      resolvedSourceBytes = dataUrlToBytes(sourceUrl);
      sourceBytes = resolvedSourceBytes;
      if (capeHandle) capeHandle.asset.sourceBytes = resolvedSourceBytes;
    }
    // Solid capes have no uploaded image — store a 1×1 colour swatch as the
    // source so the backend round-trips something; re-edit reads the colour
    // from the transform.
    const srcBytes = solid() ? makeSolidSourcePng(bg()) : resolvedSourceBytes!;
    const srcMime = solid() ? "image/png" : sourceMime;
    setSaving(true);
    try {
      const transform: CapeTransform = {
        dx,
        dy,
        scale: scale(),
        rot: rot(),
        bg: bg(),
        res: res(),
        animated: !solid() && isAnimated(),
        solid: solid(),
      };
      const cape = await saveCustomCape(
        props.editing?.id ?? null,
        name().trim() || "Custom Cape",
        baked,
        srcBytes,
        srcMime,
        transform,
      );
      if (solid()) {
        invalidateCachedCape(cape.id);
      } else if (frameSrc && sourceUrl) {
        if (ownsFrameSrc) {
          // Hand ownership of our freshly decoded FrameSource directly to the
          // shared cache so Skins and in-game baking reuse it in 0ms.
          seedCachedCape(cape.id, sourceUrl, frameSrc, srcBytes, srcMime);
          ownsFrameSrc = false;
        } else if (capeHandle && capeHandle.capeId !== cape.id) {
          seedCachedCape(cape.id, sourceUrl, frameSrc, srcBytes, srcMime);
        }
      }
      showToast({ title: "Cape saved", message: cape.name, type: "success" });
      props.onSaved(cape);
      props.onClose();
    } catch (e) {
      showToast({ title: "Save failed", message: String(e), type: "error" });
    } finally {
      setSaving(false);
    }
  };

  // ─── Lifecycle ───

  onMount(async () => {
    cachedAccent =
      getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#8270f5";

    if (previewCanvas) {
      viewer = new SkinViewer({ canvas: previewCanvas, width: 248, height: 342 });
      viewer.controls.enableZoom = false;
      viewer.zoom = 0.8;
      // Straight-on 180° back view matching the Capes & Wings stage.
      viewer.playerObject.rotation.y = Math.PI;
      viewer.controls.update();
      if (props.skinTexture) {
        try {
          viewer.loadSkin(props.skinTexture);
        } catch (e) {
          console.error("Preview skin load failed:", e);
        }
      }
    }

    // Re-editing: check the shared decoded cape cache synchronously first (0ms
    // open for the active cape). On a cold miss, show the baked poster on the
    // 3D preview right away and decode progressively from frame 0.
    if (props.editing) {
      if (props.editing.transform.solid) {
        setSolid(true);
        setSourceReady(true);
        redrawWorkspace();
        updatePreview();
        return;
      }

      const applyCachedHandle = (handle: CapeCacheHandle) => {
        releaseCurrentSource();
        capeHandle = handle;
        ownsFrameSrc = false;
        attachFrameSource(handle.asset.frameSrc);
        sourceUrl = handle.asset.sourceUrl;
        sourceBytes = handle.asset.sourceBytes ?? null;
        sourceMime = handle.asset.sourceMime ?? "image/png";
        const animated = handle.asset.frameSrc.animated;
        setIsAnimated(animated);
        if (animated) startAnim();
        setHasImage(true);
        setSourceReady(true);
        lastAnimFrame = frameSrc ? frameSrc.current() : null;
        redrawWorkspace();
        updatePreview();
      };

      const hit = peekCapeHandle(props.editing.id);
      if (hit) {
        applyCachedHandle(hit);
        return;
      }

      // Cold path: paint clean 2D workspace + baked 3D cape immediately so
      // neither panel looks blank while the source fetches.
      redrawWorkspace();
      if (viewer && props.editing.texture) {
        try {
          const r = viewer.loadCape(props.editing.texture, { backEquipment: "cape" }) as unknown as
            | Promise<unknown>
            | undefined;
          if (r && typeof r.then === "function") r.catch(() => {});
        } catch {}
      }

      try {
        const handle = await acquireCapeHandle(props.editing.id, () =>
          readCustomCapeSource(props.editing!.id),
        );
        if (disposed) {
          handle.release();
          return;
        }
        applyCachedHandle(handle);
      } catch (e) {
        if (!disposed) {
          setHasImage(false);
          setSourceReady(false);
          console.error("Failed to load cape for editing:", e);
          showToast({ title: "Couldn't load cape for editing", message: String(e), type: "error" });
        }
      }
      return;
    }

    refresh();
  });

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    // If an inner popover (like the color picker) is open, let it handle Escape first
    if (document.querySelector(".color-pop")) return;
    if (saving()) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    props.onClose();
  };

  window.addEventListener("keydown", onKeyDown, true);

  onCleanup(() => {
    disposed = true;
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    if (previewRaf) cancelAnimationFrame(previewRaf);
    stopAnim();
    releaseCurrentSource();
    viewer?.dispose();
    viewer = undefined;
  });

  return (
    <div
      class="modal-overlay cape-editor-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving()) {
          props.onClose();
        }
      }}
    >
      <div class="modal cape-editor-modal">
        {/* Clean Minimal Header */}
        <div class="cape-editor-header">
          <div class="cape-editor-header-left">
            <span class="cape-editor-title">
              {props.editing ? "Edit Cape" : "Cape Studio"}
            </span>
            <Show when={isAnimated() && !solid()}>
              <span class="cape-live-pill">
                <span class="cape-live-dot" />
                Animated
              </span>
            </Show>
          </div>
          <span class="cape-editor-dim">
            {solid() ? "Solid Fabric" : `${res() * 64}×${res() * 32}`}
          </span>
        </div>

        <input
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp,image/bmp"
          style="display:none"
          onChange={handleFileSelected}
        />

        {/* Airy 2-Column Workbench: Left Unified Visual Stage | Right Flush-Banded Controls */}
        <div class="cape-workbench">
          {/* Left Unified Dot-Matrix Stage (Zero Nested Card Soup) */}
          <div class="cape-stage">
            <div class="cape-stage-col">
              <div class="cape-stage-cap">
                <span class="cape-stage-name">2D Net</span>
                <span class="cape-stage-hint">Drag · Scroll</span>
              </div>
              <div class="cape-net-wrap">
                <canvas
                  ref={workspaceCanvas}
                  class="cape-workspace-canvas"
                  width={(PANEL.w + 2) * DISP}
                  height={(PANEL.h + 2) * DISP}
                  onPointerDown={onWorkspacePointerDown}
                  onWheel={onWorkspaceWheel}
                  style={{ cursor: hasImage() && !solid() ? "move" : "default" }}
                />
                <Show when={!hasImage() && !solid()}>
                  <button type="button" class="cape-workspace-dropzone" onClick={handleUploadClick}>
                    <div class="cape-dropzone-icon">
                      <IconUpload />
                    </div>
                    <span class="cape-dropzone-title">Upload Image or GIF</span>
                    <span class="cape-dropzone-sub">PNG · JPG · GIF · WEBP</span>
                  </button>
                </Show>
              </div>
            </div>

            <div class="cape-stage-divider" aria-hidden="true" />

            <div class="cape-stage-col cape-stage-col--3d">
              <div class="cape-stage-cap">
                <span class="cape-stage-name">3D Preview</span>
                <span class="cape-stage-hint">Drag to orbit</span>
              </div>
              <canvas ref={previewCanvas} class="cape-preview-canvas" />
            </div>
          </div>

          {/* Right Flush-Banded Control Rail */}
          <aside class="cape-inspector">
            <div class="cape-inspector-scroll">
              {/* Band 1: Name & Mode */}
              <div class="cape-band">
                <div class="cape-field">
                  <label class="cape-label">Name</label>
                  <input
                    class="cape-text-input"
                    value={name()}
                    onInput={(e) => setName(e.currentTarget.value)}
                    placeholder="Custom Cape"
                  />
                </div>

                <div class="segmented cape-mode-seg">
                  <button
                    type="button"
                    class={`seg-btn ${!solid() ? "active" : ""}`}
                    onClick={() => setMode(false)}
                  >
                    Image / GIF
                  </button>
                  <button
                    type="button"
                    class={`seg-btn ${solid() ? "active" : ""}`}
                    onClick={() => setMode(true)}
                  >
                    Solid Color
                  </button>
                </div>
              </div>

              {/* Band 2A: Solid Color Mode */}
              <Show when={solid()}>
                <div class="cape-band">
                  <div class="cape-row-head">
                    <span class="cape-label">Fabric Color</span>
                    <span class="cape-mono-val">{bg()}</span>
                  </div>
                  <div class="cape-color-row">
                    <ColorPicker value={bg()} onInput={handleBg} label="Cape colour" />
                    <span class="cape-color-hint">Clean solid cloth across all cape faces.</span>
                  </div>
                </div>
              </Show>

              {/* Band 2B: Image / Animated Mode */}
              <Show when={!solid()}>
                <div class="cape-band">
                  <div class="cape-quick-actions">
                    <button type="button" class="btn btn--sm" onClick={handleUploadClick}>
                      <IconUpload />
                      <span>{hasImage() ? "Replace" : "Upload"}</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn--sm"
                      onClick={rotateQuarter}
                      disabled={!hasImage()}
                    >
                      <IconRotate />
                      <span>90°</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn--sm"
                      onClick={handleCenter}
                      disabled={!hasImage()}
                    >
                      <span>Center</span>
                    </button>
                  </div>

                  {/* Clean Borderless Sliders */}
                  <div class="cape-slider-row" classList={{ disabled: !hasImage() }}>
                    <div class="cape-row-head">
                      <span class="cape-label">Scale</span>
                      <span class="cape-mono-val">{fmtScale(scale())}×</span>
                    </div>
                    <input
                      type="range"
                      class="cape-range"
                      min="0"
                      max={SCALE_STEPS}
                      step="1"
                      value={scaleToPos(scale())}
                      disabled={!hasImage()}
                      style={`--slider-pct:${(scaleToPos(scale()) / SCALE_STEPS) * 100}%`}
                      onInput={(e) => handleScale(posToScale(parseFloat(e.currentTarget.value)))}
                    />
                  </div>

                  <div class="cape-slider-row" classList={{ disabled: !hasImage() }}>
                    <div class="cape-row-head">
                      <span class="cape-label">Rotation</span>
                      <span class="cape-mono-val">{Math.round(rot())}°</span>
                    </div>
                    <input
                      type="range"
                      class="cape-range"
                      min="0"
                      max="359"
                      step="1"
                      value={rot()}
                      disabled={!hasImage()}
                      style={`--slider-pct:${(rot() / 359) * 100}%`}
                      onInput={(e) => handleRot(snapAngle(parseFloat(e.currentTarget.value)))}
                    />
                  </div>
                </div>

                <div class="cape-band cape-band--meta">
                  <div class="cape-kv-row">
                    <span class="cape-label">Edge Fill</span>
                    <div class="cape-edge-pick">
                      <span class="cape-mono-val">{bg()}</span>
                      <ColorPicker value={bg()} onInput={handleBg} label="Edge fill colour" />
                    </div>
                  </div>

                  <div class="cape-kv-row">
                    <span class="cape-label">Resolution</span>
                    <Dropdown
                      value={String(res())}
                      options={resChoices()}
                      onChange={handleRes}
                      width="156px"
                      openUp
                    />
                  </div>
                </div>
              </Show>
            </div>

            {/* Pinned Clean Footer */}
            <div class="cape-editor-footer">
              <button type="button" class="btn btn--sm" onClick={props.onClose}>
                Cancel
              </button>
              <button
                type="button"
                class="btn btn--primary btn--sm"
                onClick={handleSave}
                disabled={(!solid() && (!hasImage() || !sourceReady())) || saving()}
              >
                <IconCheck />
                <span>{saving() ? "Saving…" : "Save Cape"}</span>
              </button>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
};

export default CustomCapeEditor;
