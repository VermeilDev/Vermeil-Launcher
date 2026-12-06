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

/**
 * True 3D perspective voxel ember particle background.
 * Particles live in 3D world space (x, y, z) and project toward a configurable
 * vanishing point (matching the 3D floor grid horizon), with natural depth scaling,
 * parallax drift, atmospheric attenuation, and cursor repulsion.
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

  const count = options?.count ?? 85;
  const repel = options?.repel ?? true;
  const vpXNorm = options?.vpX ?? 0.5;
  const vpYNorm = options?.vpY ?? 0.48;
  const floorOrigin = options?.floorOrigin ?? true;

  const FOCAL = 420;
  const Z_MIN = 80;
  const Z_MAX = 900;

  let W = 0;
  let H = 0;
  let raf = 0;
  const rnd = (a: number, b: number) => a + Math.random() * (b - a);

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

  const pickColor = (): { col: string; isGold: boolean } => {
    const isGold = Math.random() < 0.34;
    const themeCols = getThemeAccentRgbList();
    const col = isGold
      ? GOLD_COLS[Math.floor(Math.random() * GOLD_COLS.length)]
      : themeCols[Math.floor(Math.random() * themeCols.length)];
    return { col, isGold };
  };

  const getFloorY = () => Math.max(160, (H || 340) * (1 - vpYNorm) * 1.55);
  const getCeilingY = () => -Math.max(180, (H || 340) * vpYNorm * 2.2);

  const makePt = (initial = false): VoxelEmber3D => {
    // Distribute Z slightly biased toward mid/far so the field feels deep rather than crowded near the lens
    const z = Z_MIN + Math.pow(Math.random(), 0.85) * (Z_MAX - Z_MIN);
    const spanX = Math.max(540, (W || 1000) * 1.15);
    const floorY = getFloorY();
    const ceilY = getCeilingY();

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
    const { col, isGold } = pickColor();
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
  };

  const pts: VoxelEmber3D[] = [];

  const resize = () => {
    const rect = container.getBoundingClientRect();
    const oldW = W;
    const oldH = H;
    W = rect.width;
    H = rect.height;
    if (W <= 0 || H <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (oldW <= 0 || oldH <= 0) {
      const spanX = Math.max(540, W * 1.15);
      const floorY = getFloorY();
      const ceilY = getCeilingY();
      for (const p of pts) {
        p.x = rnd(-spanX, spanX);
        p.y = rnd(ceilY * 0.75, floorY);
      }
    }
  };

  resize();
  for (let i = 0; i < count; i++) {
    pts.push(makePt(true));
  }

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

  let lastTheme = currentTheme();

  const frame = () => {
    if (W <= 0 || H <= 0 || gameRunning()) {
      raf = requestAnimationFrame(frame);
      return;
    }

    const activeTheme = currentTheme();
    if (activeTheme !== lastTheme) {
      lastTheme = activeTheme;
      const themeCols = getThemeAccentRgbList();
      for (const p of pts) {
        if (!p.isGold) {
          p.col = themeCols[Math.floor(Math.random() * themeCols.length)];
        }
      }
    }

    ctx.clearRect(0, 0, W, H);

    const vpX = W * vpXNorm;
    const vpY = H * vpYNorm;
    const floorY = getFloorY();
    const ceilY = getCeilingY();
    const spanX = Math.max(540, W * 1.15);

    for (const p of pts) {
      // Subtle 3D thermal sway + depth drift
      p.flickerPhase += p.flickerSpeed;
      p.vx += (p.bvx + Math.sin(p.flickerPhase * 0.7) * p.swayAmp - p.vx) * 0.04;
      p.vy += (p.bvy - p.vy) * 0.04;

      const scalePre = FOCAL / (p.z + FOCAL);
      const sxPre = vpX + p.x * scalePre;
      const syPre = vpY + p.y * scalePre;

      if (repel && mouseActive) {
        const dx = sxPre - mouseX;
        const dy = syPre - mouseY;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < REPEL_RADIUS && dist > 0.01) {
          const push = (1 - dist / REPEL_RADIUS) * REPEL_FORCE * (0.6 + scalePre);
          p.vx += ((dx / dist) * push) / Math.max(0.35, scalePre);
          p.vy += ((dy / dist) * push) / Math.max(0.35, scalePre);
        }
      }

      p.x += p.vx;
      p.y += p.vy;
      p.z += p.vz;

      // Respawn on the 3D floor when drifting above ceiling or out of depth bounds
      if (p.y < ceilY || p.z < Z_MIN * 0.65 || p.z > Z_MAX * 1.1) {
        const next = makePt(false);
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

      const scale = FOCAL / (p.z + FOCAL);
      const sx = vpX + p.x * scale;
      const sy = vpY + p.y * scale;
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

      const shimmer = 1 + Math.sin(p.flickerPhase) * 0.14;
      const alpha = Math.min(1, Math.max(0, p.baseAlpha * depthFade * floorFade * screenFade * nearFade * shimmer));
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
