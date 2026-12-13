// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, For, Show, createEffect, createMemo, createSignal } from "solid-js";
import {
  clearGameLogs,
  downloads,
  ensureAccountOrPrompt,
  gameRunning,
  instances,
  launchingInstanceId,
  runningInstanceId,
  pinnedInstanceIds,
  pinSelectorOpen,
  setActiveInstanceId,
  setActiveScreen,
  setGameLaunched,
  setGameRunning,
  setInitialInstanceTab,
  setLaunchingInstanceId,
  setPinSelectorOpen,
  showToast,
  togglePinInstance,
} from "../App";
import { InstanceSummary, launchInstance, stopInstance } from "../ipc/commands";
import { resolveAssetUrl } from "../lib/assets";
import { formatPlaytime } from "../lib/format";
import { loaderLabel } from "../lib/loader";
import {
  IconDownload,
  IconPin,
  IconPlay,
  IconPlus,
  IconSearch,
  IconX,
} from "../components/Icons";

/**
 * Centered Spotlight Quick Switcher (Ctrl+P).
 *
 * Surfaces unlimited pinned instances at the top (with 1-9 hotkeys when search
 * is empty) followed by the rest of the library, with instant filtering, 1-click
 * pin/unpin toggling, and direct Play/Stop actions.
 */
const QuickSwitchPalette: Component = () => {
  const [query, setQuery] = createSignal("");
  const [selectedIndex, setSelectedIndex] = createSignal(0);
  let inputRef: HTMLInputElement | undefined;
  let listRef: HTMLDivElement | undefined;

  const allInstances = () => instances() ?? [];
  const pinnedSet = createMemo(() => new Set(pinnedInstanceIds()));

  const matchesQuery = (inst: InstanceSummary, q: string) => {
    if (!q) return true;
    return (
      (inst.name || "").toLowerCase().includes(q) ||
      (inst.game_version || "").toLowerCase().includes(q) ||
      (inst.loader?.type || "vanilla").toLowerCase().includes(q)
    );
  };

  const pinnedList = createMemo(() => {
    const q = query().trim().toLowerCase();
    const byId = new Map(allInstances().map((i) => [i.id, i]));
    return pinnedInstanceIds()
      .map((id) => byId.get(id))
      .filter((inst): inst is InstanceSummary => Boolean(inst) && matchesQuery(inst!, q));
  });

  const otherList = createMemo(() => {
    const q = query().trim().toLowerCase();
    const pSet = pinnedSet();
    return allInstances()
      .filter((inst) => !pSet.has(inst.id) && matchesQuery(inst, q))
      .sort((a, b) => {
        const ta = a.last_played ? new Date(a.last_played).getTime() : 0;
        const tb = b.last_played ? new Date(b.last_played).getTime() : 0;
        if (tb !== ta) return tb - ta;
        return (a.name || "").localeCompare(b.name || "", undefined, { sensitivity: "base" });
      });
  });

  const flatList = createMemo(() => [...pinnedList(), ...otherList()]);

  // Reset search and focus input each time the palette opens.
  createEffect(() => {
    if (pinSelectorOpen()) {
      setQuery("");
      setSelectedIndex(0);
      requestAnimationFrame(() => {
        inputRef?.focus();
      });
    }
  });

  // Clamp selection when the filtered list shrinks.
  createEffect(() => {
    const len = flatList().length;
    if (len === 0) {
      setSelectedIndex(0);
    } else if (selectedIndex() >= len) {
      setSelectedIndex(len - 1);
    }
  });

  const close = () => {
    setPinSelectorOpen(false);
  };

  const openInstance = (inst: InstanceSummary) => {
    setActiveInstanceId(inst.id);
    setInitialInstanceTab("content");
    setActiveScreen("mods");
    close();
  };

  const isInstanceInstalling = (inst: InstanceSummary) =>
    downloads().some(
      (d) =>
        d.status === "downloading" &&
        (d.instanceId
          ? d.instanceId === inst.id
          : (d.category === "instance" || d.category === "modpack") && d.name === inst.name)
    );

  const isRunningThis = (instId: string) => gameRunning() && runningInstanceId() === instId;
  const isLaunchingThis = (instId: string) => launchingInstanceId() === instId;

  const handlePlayOrStop = async (inst: InstanceSummary, e?: MouseEvent) => {
    e?.stopPropagation();
    if (launchingInstanceId()) {
      showToast({
        title: "Launching in progress",
        message: "Please wait for the current launch to finish.",
        type: "info",
      });
      return;
    }
    if (isRunningThis(inst.id)) {
      close();
      try {
        await stopInstance();
        setGameRunning(false);
      } catch (err) {
        showToast({ title: "Stop failed", message: String(err), type: "error" });
      }
      return;
    }
    if (!(await ensureAccountOrPrompt())) return;
    if (isInstanceInstalling(inst)) {
      showToast({
        title: "Installing",
        message: "Please wait for installation to finish",
        type: "info",
      });
      return;
    }
    if (gameRunning()) {
      showToast({
        title: "Game already running",
        message: "Another game instance is currently active. Please close it first.",
        type: "info",
      });
      return;
    }
    close();
    setActiveInstanceId(inst.id);
    setLaunchingInstanceId(inst.id);
    setGameRunning(true);
    setInitialInstanceTab("logs");
    setGameLaunched(true);
    setActiveScreen("mods");
    clearGameLogs(inst.id);
    try {
      await launchInstance(inst.id);
    } catch (err) {
      setGameRunning(false);
      showToast({ title: "Launch failed", message: String(err), type: "error" });
    } finally {
      setLaunchingInstanceId(null);
    }
  };

  const scrollSelectedIntoView = (idx: number) => {
    requestAnimationFrame(() => {
      const el = listRef?.querySelector<HTMLElement>(`[data-qs-idx="${idx}"]`);
      el?.scrollIntoView({ block: "nearest" });
    });
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }

    const list = flatList();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (list.length === 0) return;
      const next = (selectedIndex() + 1) % list.length;
      setSelectedIndex(next);
      scrollSelectedIntoView(next);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (list.length === 0) return;
      const next = (selectedIndex() - 1 + list.length) % list.length;
      setSelectedIndex(next);
      scrollSelectedIntoView(next);
      return;
    }
    if (e.key === "Enter") {
      const active = list[selectedIndex()];
      if (!active) return;
      e.preventDefault();
      if (e.shiftKey) {
        handlePlayOrStop(active);
      } else {
        openInstance(active);
      }
      return;
    }
    // 1-9 direct jump to pinned instances when search box is empty
    if (!query().trim() && !e.ctrlKey && !e.altKey && !e.metaKey && /^[1-9]$/.test(e.key)) {
      const idx = parseInt(e.key, 10) - 1;
      const target = pinnedList()[idx];
      if (target) {
        e.preventDefault();
        openInstance(target);
      }
    }
  };

  const renderRow = (inst: InstanceSummary, flatIdx: () => number, pinHotkey?: () => number | null) => {
    const iconUrl = () => resolveAssetUrl(inst.icon);
    const loader = inst.loader?.type || "vanilla";
    const isPinned = () => pinnedSet().has(inst.id);
    const isSelected = () => selectedIndex() === flatIdx();
    const isRunning = () => isRunningThis(inst.id);
    const isLaunching = () => isLaunchingThis(inst.id);
    const isInstalling = () => isInstanceInstalling(inst);

    return (
      <div
        class={`qs-row ${isSelected() ? "selected" : ""}`}
        data-qs-idx={flatIdx()}
        onMouseMove={() => {
          if (selectedIndex() !== flatIdx()) setSelectedIndex(flatIdx());
        }}
        onClick={() => openInstance(inst)}
      >
        <Show when={pinHotkey && pinHotkey() !== null}>
          <span class="qs-kbd">{pinHotkey!()}</span>
        </Show>

        <div class={`qs-ico loader-${loader}`}>
          <Show
            when={iconUrl()}
            fallback={<span>{(inst.name || "?").trim().charAt(0).toUpperCase() || "?"}</span>}
          >
            <img
              src={iconUrl()!}
              alt=""
              draggable={false}
              onError={(e) => {
                e.currentTarget.style.display = "none";
              }}
            />
          </Show>
        </div>

        <div class="qs-info">
          <div class="qs-name">{inst.name}</div>
          <div class="qs-meta">
            <span class={`qs-loader loader-${loader}`}>
              {loaderLabel(loader)} {inst.game_version}
            </span>
            <Show when={inst.mod_count > 0}>
              <span class="qs-sep">·</span>
              <span>{inst.mod_count} {inst.mod_count === 1 ? "mod" : "mods"}</span>
            </Show>
            <Show when={(inst.total_play_seconds || 0) > 0}>
              <span class="qs-sep">·</span>
              <span>{formatPlaytime(inst.total_play_seconds)}</span>
            </Show>
          </div>
        </div>

        <div class="qs-acts">
          <button
            type="button"
            class={`qs-pin-btn tip-left ${isPinned() ? "pinned" : ""}`}
            data-tip={isPinned() ? "Unpin" : "Pin"}
            aria-label={isPinned() ? `Unpin ${inst.name}` : `Pin ${inst.name}`}
            onClick={(e) => {
              e.stopPropagation();
              togglePinInstance(inst.id, inst.name);
              inputRef?.focus();
            }}
          >
            <IconPin />
          </button>

          <button
            type="button"
            class={`btn btn--sm qs-play-btn ${isRunning() ? "btn--danger" : isPinned() ? "btn--primary" : ""}`}
            disabled={isLaunching() || isInstalling()}
            onClick={(e) => handlePlayOrStop(inst, e)}
          >
            <Show
              when={!isLaunching() && !isInstalling()}
              fallback={
                <>
                  <IconDownload />
                  <span>{isLaunching() ? "Starting" : "Installing"}</span>
                </>
              }
            >
              <Show
                when={isRunning()}
                fallback={
                  <>
                    <IconPlay />
                    <span>Play</span>
                  </>
                }
              >
                <svg viewBox="0 0 24 24" fill="currentColor" width="11" height="11">
                  <rect x="6" y="6" width="12" height="12" rx="1.5" />
                </svg>
                <span>Stop</span>
              </Show>
            </Show>
          </button>
        </div>
      </div>
    );
  };

  return (
    <Show when={pinSelectorOpen()}>
      <div class="qs-overlay" onClick={close} onKeyDown={handleKeyDown}>
        <div
          class="qs-palette"
          role="dialog"
          aria-modal="true"
          aria-label="Quick Switch Instances"
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Search Input Bar */}
          <div class="qs-search">
            <span class="qs-search-ico"><IconSearch /></span>
            <input
              ref={inputRef}
              type="text"
              class="qs-search-input"
              placeholder="Jump to or launch an instance..."
              value={query()}
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                setSelectedIndex(0);
              }}
            />
            <Show when={query().length > 0}>
              <button
                type="button"
                class="qs-search-clear tip-below"
                data-tip="Clear search"
                aria-label="Clear search"
                onClick={() => {
                  setQuery("");
                  setSelectedIndex(0);
                  inputRef?.focus();
                }}
              >
                <IconX />
              </button>
            </Show>
            <span class="qs-kbd-pill">Esc</span>
          </div>

          {/* Results List */}
          <div class="qs-list" ref={listRef}>
            <Show
              when={allInstances().length > 0}
              fallback={
                <div class="qs-empty">
                  <div class="qs-empty-title">No instances yet</div>
                  <div class="qs-empty-sub">Create or import an instance to switch and launch from here.</div>
                  <button
                    type="button"
                    class="btn btn--primary btn--sm"
                    onClick={() => {
                      close();
                      setActiveScreen("create-choose");
                    }}
                  >
                    <IconPlus />
                    <span>New Instance</span>
                  </button>
                </div>
              }
            >
              <Show
                when={flatList().length > 0}
                fallback={
                  <div class="qs-empty">
                    <div class="qs-empty-title">No matching instances</div>
                    <div class="qs-empty-sub">Nothing matched "{query()}".</div>
                  </div>
                }
              >
                <Show when={pinnedList().length > 0}>
                  <div class="qs-section-label">
                    <span>Pinned ({pinnedList().length})</span>
                    <span>Quick Launch</span>
                  </div>
                  <For each={pinnedList()}>
                    {(inst, idx) =>
                      renderRow(
                        inst,
                        () => idx(),
                        () => (!query().trim() && idx() < 9 ? idx() + 1 : null)
                      )
                    }
                  </For>
                </Show>

                <Show when={otherList().length > 0}>
                  <div class="qs-section-label">
                    <span>{pinnedList().length > 0 ? "All Instances" : `Instances (${otherList().length})`}</span>
                    <span>Click pin to favorite</span>
                  </div>
                  <For each={otherList()}>
                    {(inst, idx) =>
                      renderRow(inst, () => pinnedList().length + idx())
                    }
                  </For>
                </Show>
              </Show>
            </Show>
          </div>

          {/* Keyboard Footer */}
          <div class="qs-footer">
            <div class="qs-footer-hints">
              <span><kbd class="qs-kbd-pill">↑↓</kbd> Navigate</span>
              <span><kbd class="qs-kbd-pill">↵</kbd> Open</span>
              <span><kbd class="qs-kbd-pill">Shift+↵</kbd> Play</span>
              <Show when={!query().trim() && pinnedList().length > 0}>
                <span><kbd class="qs-kbd-pill">1–{Math.min(9, pinnedList().length)}</kbd> Jump</span>
              </Show>
            </div>
            <span class="qs-footer-count">{allInstances().length} total</span>
          </div>
        </div>
      </div>
    </Show>
  );
};

export default QuickSwitchPalette;
