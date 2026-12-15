// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { currentTheme, gameRunning } from "../App";
import { getThemeDefinition } from "./theme";

export interface VoxelEmberOptions {
  /** Number of ember particles (default: 85). */
  count?: number;
  /** Enable cursor repulsion interaction (default: true). */
  repel?: boolean;
  /** Normalized vanishing point X (0..1, default: 0.5). */
  vpX?: number;
  /** Normalized vanishing point Y (0..1, default: 0.48). */
  vpY?: number;
  /** Spawn embers directly off a receding 3D floor plane below the horizon (default: true). */
  floorOrigin?: boolean;
}

const GOLD_COLS = [
  "250, 204, 21",  // Warm bright gold
  "251, 191, 36",  // Radiant amber
  "245, 158, 11",  // Deep honey amber
  "253, 224, 71",  // Incandescent yellow spark
  "254, 240, 138", // White-gold shimmer
];

function getThemeAccentRgbList(): string[] {
  try {
    const def = getThemeDefinition(currentTheme());
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue("--accent")
      .trim();
    const accent = raw.startsWith("#") ? raw : def.primaryColor;
    if (accent.startsWith("#")) {
      const hex = accent.replace("#", "");
      const r = parseInt(hex.substring(0, 2), 16);
      const g = parseInt(hex.substring(2, 4), 16);
      const b = parseInt(hex.substring(4, 6), 16);
      if (!isNaN(r) && !isNaN(g) && !isNaN(b)) {
        return [
          `${r}, ${g}, ${b}`,
          `${Math.min(255, Math.round(r * 1.15))}, ${Math.min(255, Math.round(g * 1.15))}, ${Math.min(255, Math.round(b * 1.15))}`,
          `${Math.max(0, Math.round(r * 0.85))}, ${Math.max(0, Math.round(g * 0.85))}, ${Math.max(0, Math.round(b * 0.85))}`,
        ];
      }
    }
  } catch {}
  return ["139, 92, 246", "168, 85, 247", "192, 132, 252"];
}

const UNIFIED_VP_X = 0.5;
const UNIFIED_VP_Y = 0.46;
const MAX_EMBERS = 85;
const CORE_EMBERS = 42;
const FOCAL = 420;
const Z_MIN = 80;
const Z_MAX = 900;

interface VoxelEmber3D {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  bvx: number;
  bvy: number;
  baseSz: number;
  baseAlpha: number;
  col: string;
  isGold: boolean;
  flickerPhase: number;
  flickerSpeed: number;
  swayAmp: number;
}

const rnd = (a: number, b: number) => a + Math.random() * (b - a);

function pickEmberColor(): { col: string; isGold: boolean } {
  const isGold = Math.random() < 0.34;
  const themeCols = getThemeAccentRgbList();
  const col = isGold
    ? GOLD_COLS[Math.floor(Math.random() * GOLD_COLS.length)]
    : themeCols[Math.floor(Math.random() * themeCols.length)];
  return { col, isGold };
}

/**
 * Single persistent 3D ember world shared across Splash, Home, Skins, Library,
 * Create Hub, and Account so particles keep drifting seamlessly from their exact
 * screen positions when navigating between views (never regenerating or jumping).
 */
const sharedWorld = {
  pts: [] as VoxelEmber3D[],
  lastTheme: "" as string,
  lastStepMs: 0,
  refW: 0,
  refH: 0,
};

function getWorldBounds(w: number, h: number, vpYNorm: number) {
  const refW = Math.max(w, 640);
  const refH = Math.max(h, 340);
  const floorY = Math.max(160, refH * (1 - vpYNorm) * 1.55);
  const ceilY = -Math.max(180, refH * vpYNorm * 2.2);
  const spanX = Math.max(540, refW * 1.15);
  return { floorY, ceilY, spanX };
}

function makeWorldEmber(
  w: number,
  h: number,
  vpYNorm: number,
  floorOrigin: boolean,
  initial: boolean,
): VoxelEmber3D {
  // Distribute Z slightly biased toward mid/far so the field feels deep rather than crowded near the lens
  const z = Z_MIN + Math.pow(Math.random(), 0.85) * (Z_MAX - Z_MIN);
  const { floorY, ceilY, spanX } = getWorldBounds(w, h, vpYNorm);

  const x = rnd(-spanX, spanX);
  const y = initial
    ? rnd(ceilY * 0.75, floorY)
    : floorOrigin
      ? floorY + rnd(-10, 28)
      : floorY + rnd(10, 60);

  const vy = rnd(-0.34, -0.76);
  const vx = rnd(-0.14, 0.14);
  const vz = rnd(-0.18, 0.18);
  const baseSz = rnd(3.2, 6.2);
  const { col, isGold } = pickEmberColor();
  let baseAlpha = rnd(0.42, 0.82);
  if (isGold) {
    baseAlpha = Math.min(0.95, baseAlpha * 1.18);
  }

  return {
    x,
    y,
    z,
    vx,
    vy,
    vz,
    bvx: vx,
    bvy: vy,
    baseSz,
    baseAlpha,
    col,
    isGold,
    flickerPhase: rnd(0, Math.PI * 2),
    flickerSpeed: rnd(0.02, 0.055),
    swayAmp: rnd(0.04, 0.14),
  };
}

function ensureWorldInitialized(w: number, h: number, vpYNorm: number, floorOrigin: boolean) {
  if (sharedWorld.pts.length >= MAX_EMBERS) return;
  const initW = w || window.innerWidth || 1280;
  const initH = h || window.innerHeight || 720;
  sharedWorld.refW = initW;
  sharedWorld.refH = initH;
  sharedWorld.lastTheme = currentTheme();
  sharedWorld.lastStepMs = performance.now();
  while (sharedWorld.pts.length < MAX_EMBERS) {
    sharedWorld.pts.push(makeWorldEmber(initW, initH, vpYNorm, floorOrigin, true));
  }
}

/**
 * True 3D perspective voxel ember particle background backed by a single
 * persistent world state across all screens. Projects relative to window
 * coordinates so embers align pixel-for-pixel across Splash, Home, Skins,
 * Library, Create Hub, and Account—never teleporting on navigation.
 * Automatically idles when the window is hidden or a game is running.
 */
export function initVoxelEmbers(
  canvas: HTMLCanvasElement,
  container: HTMLElement,
  options?: VoxelEmberOptions,
): () => void {
  const reduceMotion =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduceMotion) return () => {};

  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) return () => {};

  const count = Math.min(options?.count ?? 85, MAX_EMBERS);
  const repel = options?.repel ?? true;
  const vpXNorm = options?.vpX ?? UNIFIED_VP_X;
  const vpYNorm = options?.vpY ?? UNIFIED_VP_Y;
  const floorOrigin = options?.floorOrigin ?? true;

  let W = 0;
  let H = 0;
  let rectLeft = 0;
  let rectTop = 0;
  let raf = 0;
  const mountTs = performance.now();

  const resize = () => {
    const rect = container.getBoundingClientRect();
    W = rect.width;
    H = rect.height;
    rectLeft = rect.left;
    rectTop = rect.top;
    if (W <= 0 || H <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  resize();
  ensureWorldInitialized(
    window.innerWidth || W,
    window.innerHeight || H,
    vpYNorm,
    floorOrigin,
  );

  const ro = new ResizeObserver(resize);
  ro.observe(container);

  const REPEL_RADIUS = 120;
  const REPEL_FORCE = 0.85;
  let mouseX = -9999;
  let mouseY = -9999;
  let mouseActive = false;

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    const rect = container.getBoundingClientRect();
    mouseX = e.clientX - rect.left;
    mouseY = e.clientY - rect.top;
    mouseActive = true;
  };

  const onPointerLeave = () => {
    mouseActive = false;
  };

  if (repel) {
    container.addEventListener("pointermove", onPointerMove, { passive: true });
    container.addEventListener("pointerleave", onPointerLeave, { passive: true });
  }

  const frame = () => {
    if (W <= 0 || H <= 0 || gameRunning()) {
      raf = requestAnimationFrame(frame);
      return;
    }

    const now = performance.now();
    const winW = window.innerWidth || W;
    const winH = window.innerHeight || H;
    sharedWorld.refW = winW;
    sharedWorld.refH = winH;

    // Project from a shared window-space vanishing point offset by this canvas's
    // top/left origin so Splash (top: 0) and content screens (top: 40px) match 1:1.
    const vpX = winW * vpXNorm - rectLeft;
    const vpY = winH * vpYNorm - rectTop;
    const { floorY, ceilY, spanX } = getWorldBounds(winW, winH, vpYNorm);

    const activeTheme = currentTheme();
    if (activeTheme !== sharedWorld.lastTheme) {
      sharedWorld.lastTheme = activeTheme;
      const themeCols = getThemeAccentRgbList();
      for (const p of sharedWorld.pts) {
        if (!p.isGold) {
          p.col = themeCols[Math.floor(Math.random() * themeCols.length)];
        }
      }
    }

    // Step the shared particle physics at most once per animation frame (so overlapping
    // canvases like Splash dissolving into Home never double-step motion).
    const elapsedMs = now - sharedWorld.lastStepMs;
    if (elapsedMs >= 4) {
      sharedWorld.lastStepMs = now;
      // Cap step delta so returning from a dense screen without embers (e.g. Settings)
      // resumes gently from where particles left off rather than teleporting.
      const dtScale = Math.min(Math.max(elapsedMs / 16.6667, 0.25), 2.5);

      for (const p of sharedWorld.pts) {
        p.flickerPhase += p.flickerSpeed * dtScale;
        const damp = Math.min(1, 0.04 * dtScale);
        p.vx += (p.bvx + Math.sin(p.flickerPhase * 0.7) * p.swayAmp - p.vx) * damp;
        p.vy += (p.bvy - p.vy) * damp;

        p.x += p.vx * dtScale;
        p.y += p.vy * dtScale;
        p.z += p.vz * dtScale;

        // Respawn on the 3D floor when drifting above ceiling or out of depth bounds
        if (p.y < ceilY || p.z < Z_MIN * 0.65 || p.z > Z_MAX * 1.1) {
          const next = makeWorldEmber(winW, winH, vpYNorm, floorOrigin, false);
          p.x = next.x;
          p.y = next.y;
          p.z = next.z;
          p.vx = next.vx;
          p.vy = next.vy;
          p.vz = next.vz;
          p.bvx = next.bvx;
          p.bvy = next.bvy;
          p.baseSz = next.baseSz;
          p.baseAlpha = next.baseAlpha;
          p.col = next.col;
          p.isGold = next.isGold;
        }
        if (p.x < -spanX * 1.15) p.x = spanX * 1.1;
        if (p.x > spanX * 1.15) p.x = -spanX * 1.1;
      }
    }

    ctx.clearRect(0, 0, W, H);

    // Core embers (0..41) render immediately at full continuity; extra showcase
    // embers (42..count-1 on Home/Skins) swell in softly over 280ms.
    const extraFade = Math.min(1, (now - mountTs) / 280);

    for (let i = 0; i < count; i++) {
      const p = sharedWorld.pts[i];
      if (!p) break;

      const scale = FOCAL / (p.z + FOCAL);
      const sx = vpX + p.x * scale;
      const sy = vpY + p.y * scale;

      if (repel && mouseActive) {
        const dx = sx - mouseX;
        const dy = sy - mouseY;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < REPEL_RADIUS && dist > 0.01) {
          const push = (1 - dist / REPEL_RADIUS) * REPEL_FORCE * (0.6 + scale);
          p.vx += ((dx / dist) * push) / Math.max(0.35, scale);
          p.vy += ((dy / dist) * push) / Math.max(0.35, scale);
        }
      }

      if (sx < -16 || sx > W + 16 || sy < -16 || sy > H + 16) continue;

      // Natural perspective attenuation: near sparks are brighter & crisper, distant sparks soften
      const depthNorm = Math.min(1, Math.max(0, (scale - 0.28) / 0.58));
      const depthFade = 0.28 + depthNorm * 0.72;

      // Smooth fade-in lifting off the 3D floor plane + smooth top/bottom screen edge fade
      const floorFade = Math.min(1, Math.max(0, (floorY + 24 - p.y) / 56));
      let screenFade = 1;
      if (sy > H - 42) screenFade = Math.max(0, (H - sy) / 42);
      else if (sy < 42) screenFade = Math.max(0, sy / 42);

      // Gentle near-lens fade so embers don't pop abruptly
      const nearFade = Math.min(1, Math.max(0, (p.z - Z_MIN * 0.65) / 45));

      const layerFade = i < CORE_EMBERS ? 1 : extraFade;
      const shimmer = 1 + Math.sin(p.flickerPhase) * 0.14;
      const alpha = Math.min(
        1,
        Math.max(0, p.baseAlpha * depthFade * floorFade * screenFade * nearFade * shimmer * layerFade),
      );
      if (alpha <= 0.012) continue;

      const sz = Math.max(1.5, Math.round(p.baseSz * scale));
      const px = Math.round(sx - sz / 2);
      const py = Math.round(sy - sz / 2);

      // Soft ambient halo on closest foreground sparks for extra 3D depth pop
      if (depthNorm > 0.68 && sz >= 4) {
        ctx.fillStyle = `rgba(${p.col},${(alpha * 0.22).toFixed(3)})`;
        ctx.fillRect(px - 1, py - 1, sz + 2, sz + 2);
      }

      ctx.fillStyle = `rgba(${p.col},${alpha.toFixed(3)})`;
      ctx.fillRect(px, py, sz, sz);
    }

    raf = requestAnimationFrame(frame);
  };

  raf = requestAnimationFrame(frame);

  const onVisibilityChange = () => {
    if (document.hidden) {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    } else if (!raf) {
      sharedWorld.lastStepMs = performance.now();
      raf = requestAnimationFrame(frame);
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    if (raf) cancelAnimationFrame(raf);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    ro.disconnect();
    if (repel) {
      container.removeEventListener("pointermove", onPointerMove);
      container.removeEventListener("pointerleave", onPointerLeave);
    }
  };
}
