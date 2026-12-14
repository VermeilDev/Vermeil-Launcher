// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createEffect, onMount, onCleanup } from "solid-js";
import { initVoxelEmbers } from "../lib/embers";

/**
 * Minimal boot splash — Obsidian Studio dot-matrix + subtle voxel embers
 * with the 3D Obsidian Core Cube floating dead-center, then dissolving
 * smoothly into Home.
 */
interface SplashProps {
  /** Begin the dismissal countdown (set true once the window is shown). */
  start: boolean;
  /** Called after the fade-out completes so the parent can unmount the splash. */
  onDone: () => void;
}

const REDUCE =
  typeof window !== "undefined" &&
  window.matchMedia &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const MIN_MS = REDUCE ? 240 : 1700;
const FADE_MS = 420;

const Splash: Component<SplashProps> = (props) => {
  const [done, setDone] = createSignal(false);
  let started = false;
  let rootRef: HTMLDivElement | undefined;
  let embersRef: HTMLCanvasElement | undefined;

  onMount(() => {
    if (REDUCE || !embersRef || !rootRef) return;
    const destroy = initVoxelEmbers(embersRef, rootRef, {
      count: 42,
      vpX: 0.5,
      vpY: 0.46,
      floorOrigin: true,
      repel: false,
    });
    onCleanup(destroy);
  });

  createEffect(() => {
    if (!props.start || started) return;
    started = true;

    let removeTimer: ReturnType<typeof setTimeout> | undefined;
    const minTimer = setTimeout(() => {
      setDone(true);
      removeTimer = setTimeout(() => props.onDone(), FADE_MS + 60);
    }, MIN_MS);

    onCleanup(() => {
      clearTimeout(minTimer);
      if (removeTimer) clearTimeout(removeTimer);
    });
  });

  return (
    <div
      ref={rootRef}
      class={`splash ${done() ? "is-done" : ""}`}
      role="status"
      aria-label="Loading Vermeil"
    >
      <canvas ref={embersRef} class="splash-embers" aria-hidden="true" />
      <div class="splash-center">
        <div class="splash-stage" aria-hidden="true">
          <div class="splash-float">
            <div class="splash-core-cube">
              <span class="splash-core-face front" />
              <span class="splash-core-face back" />
              <span class="splash-core-face right" />
              <span class="splash-core-face left" />
              <span class="splash-core-face top" />
              <span class="splash-core-face bottom" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Splash;
