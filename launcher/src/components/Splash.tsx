// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createEffect, onCleanup } from "solid-js";

/**
 * Minimal boot splash — enlarged 3D obsidian cube centered dead-middle;
 * the circular loading ring fades in ~1.1s after the cube appears.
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

const SPINNER_DELAY_MS = REDUCE ? 0 : 1100;
const MIN_MS = REDUCE ? 200 : 2300;
const FADE_MS = 420;

const Splash: Component<SplashProps> = (props) => {
  const [showSpinner, setShowSpinner] = createSignal(REDUCE);
  const [done, setDone] = createSignal(false);
  let started = false;

  createEffect(() => {
    if (!props.start || started) return;
    started = true;

    const spinnerTimer = setTimeout(() => {
      setShowSpinner(true);
    }, SPINNER_DELAY_MS);

    const minTimer = setTimeout(() => {
      setDone(true);
      const removeTimer = setTimeout(() => props.onDone(), FADE_MS + 60);
      onCleanup(() => clearTimeout(removeTimer));
    }, MIN_MS);

    onCleanup(() => {
      clearTimeout(spinnerTimer);
      clearTimeout(minTimer);
    });
  });

  return (
    <div
      class={`splash ${done() ? "is-done" : ""}`}
      role="status"
      aria-label="Loading Vermeil"
    >
      <div class="splash-inner">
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
        <span
          class={`splash-spinner ${showSpinner() ? "is-visible" : ""}`}
          aria-hidden="true"
        />
      </div>
    </div>
  );
};

export default Splash;
