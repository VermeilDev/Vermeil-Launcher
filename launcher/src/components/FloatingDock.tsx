// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, Show, For, createMemo, createSignal, createEffect, onMount, onCleanup } from "solid-js";
import {
  activeScreen,
  setActiveScreen,
  Screen,
  instances,
  setActiveInstanceId,
  gameRunning,
  setGameRunning,
  showToast,
  pinnedInstanceIds,
  pinSelectorOpen,
  setPinSelectorOpen,
  setInitialInstanceTab,
  dockHidden,
  autoHideDockSetting,
  dockPagination,
  paginationPosition,
  paginationScrollMode,
  activeDownloadCount,
} from "../App";
import { resolveAssetUrl } from "../lib/assets";
import {
  IconHome,
  IconGrid,
  IconSettings,
  IconShirt,
  IconPlus,
  IconDownload,
  IconX,
} from "./Icons";
import { stopInstance } from "../ipc/commands";
import {
  openPinInstancesModal,
  closePinInstancesModal,
  pinInstancesModalOpen,
  MAX_PINS,
} from "../modals/PinInstancesModal";

/**
 * Compact smoked-glass pagination bar with prev/next arrows, hardware dot
 * indicators (active page morphs into chunky accent keycap), wheel scrubbing,
 * and hold-to-jump numeric input.
 */
const DockPaginationIsland: Component = () => {
  const [holding, setHolding] = createSignal(false);
  const [inputValue, setInputValue] = createSignal("");
  const [scrolling, setScrolling] = createSignal(false);
  let scrollResetTimer: number | undefined;
  const flashScroll = () => {
    setScrolling(true);
    if (scrollResetTimer !== undefined) window.clearTimeout(scrollResetTimer);
    scrollResetTimer = window.setTimeout(() => setScrolling(false), 600);
  };
  let holdTimer: number | undefined;
  let islandEl: HTMLDivElement | undefined;
  let lastWheelTime = 0;
  const WHEEL_COOLDOWN_MS = 140;

  const handleWheel = (e: WheelEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const pag = dockPagination();
    if (!pag) return;

    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (Math.abs(delta) < 1) return;

    const now = Date.now();
    if (now - lastWheelTime < WHEEL_COOLDOWN_MS) return;
    lastWheelTime = now;

    flashScroll();

    if (delta > 0 && pag.current < pag.total) {
      pag.onPageChange(pag.current + 1);
      if (holding()) setInputValue((pag.current + 1).toString());
    } else if (delta < 0 && pag.current > 1) {
      pag.onPageChange(pag.current - 1);
      if (holding()) setInputValue((pag.current - 1).toString());
    }
  };

  onCleanup(() => {
    if (scrollResetTimer !== undefined) window.clearTimeout(scrollResetTimer);
    if (islandEl) islandEl.removeEventListener("wheel", handleWheel);
  });

  createEffect(() => {
    if (!paginationScrollMode()) return;
    const onWindowWheel = (e: WheelEvent) => {
      const pag = dockPagination();
      if (!pag || pag.total <= 1) return;
      handleWheel(e);
    };
    window.addEventListener("wheel", onWindowWheel, { passive: false });
    onCleanup(() => {
      window.removeEventListener("wheel", onWindowWheel);
    });
  });

  const startHold = () => {
    const pag = dockPagination();
    if (!pag) return;
    holdTimer = window.setTimeout(() => {
      setHolding(true);
      setInputValue((dockPagination()?.current ?? 1).toString());
      setTimeout(() => {
        const input = islandEl?.querySelector<HTMLInputElement>(".dock-page-input");
        if (input) {
          input.focus();
          input.select();
        }
      }, 20);
    }, 500);
  };

  const cancelHold = () => {
    if (holdTimer !== undefined) clearTimeout(holdTimer);
  };

  const submitInput = () => {
    const val = parseInt(inputValue(), 10);
    const pag = dockPagination();
    if (pag && !isNaN(val) && val >= 1 && val <= pag.total) {
      pag.onPageChange(val);
    }
    setHolding(false);
  };

  const MAX_DOTS = 7;
  const dots = () => {
    const pag = dockPagination();
    if (!pag) return [];
    const total = pag.total;
    const current = pag.current;
    const count = Math.min(MAX_DOTS, total);
    let start = Math.max(1, current - Math.floor(count / 2));
    if (start + count - 1 > total) start = Math.max(1, total - count + 1);
    const arr: number[] = [];
    for (let i = start; i < start + count; i++) arr.push(i);
    return arr;
  };

  const stepPage = (delta: number, e: MouseEvent) => {
    e.stopPropagation();
    const pag = dockPagination();
    if (!pag) return;
    const next = pag.current + delta;
    if (next >= 1 && next <= pag.total) {
      pag.onPageChange(next);
      flashScroll();
    }
  };

  return (
    <div
      class={`pag-bar ${holding() ? "holding" : ""}`}
      classList={{ "scroll-mode-active": paginationScrollMode() }}
      ref={(el) => {
        islandEl = el;
        el.addEventListener("wheel", handleWheel, { passive: false });
      }}
      onMouseDown={startHold}
      onMouseUp={cancelHold}
      onMouseLeave={cancelHold}
      data-tip={paginationScrollMode() ? "Scroll active (Z)" : undefined}
    >
      <Show when={!holding()}>
        <button
          type="button"
          class="pag-arrow"
          disabled={(dockPagination()?.current ?? 1) <= 1}
          aria-label="Previous page"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => stepPage(-1, e)}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>

        <div class="pag-dots">
          <For each={dots()}>
            {(page) => {
              const isActive = () => {
                const pag = dockPagination();
                return pag ? page === pag.current : false;
              };
              return (
                <button
                  type="button"
                  class={`pag-dot ${isActive() ? "active" : ""} ${isActive() && scrolling() ? "scrolling" : ""}`}
                  aria-label={`Page ${page}`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => {
                    const pag = dockPagination();
                    if (pag) {
                      pag.onPageChange(page);
                      flashScroll();
                    }
                  }}
                >
                  {isActive() ? page : ""}
                </button>
              );
            }}
          </For>
        </div>

        <button
          type="button"
          class="pag-arrow"
          disabled={(dockPagination()?.current ?? 1) >= (dockPagination()?.total ?? 1)}
          aria-label="Next page"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => stepPage(1, e)}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>
      </Show>

      <Show when={holding()}>
        <div class="dock-page-hold-input" onMouseDown={(e) => e.stopPropagation()}>
          <input
            class="dock-page-input"
            type="text"
            value={inputValue()}
            onInput={(e) => setInputValue(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitInput();
              if (e.key === "Escape") setHolding(false);
            }}
            onBlur={submitInput}
          />
          <span class="dock-page-total">/ {dockPagination()?.total ?? 1}</span>
        </div>
      </Show>
    </div>
  );
};

const FloatingDock: Component = () => {
  let dockEl: HTMLDivElement | undefined;
  const isActive = (screens: Screen[]) => screens.includes(activeScreen());
  const effectiveDockHidden = () => autoHideDockSetting() || dockHidden();

  const [nearBottom, setNearBottom] = createSignal(false);
  let leaveTimer: number | undefined;

  onMount(() => {
    const handler = (e: MouseEvent) => {
      if (!effectiveDockHidden()) {
        if (nearBottom()) setNearBottom(false);
        return;
      }

      const center = window.innerWidth / 2;
      const distFromBottom = window.innerHeight - e.clientY;

      if (!nearBottom()) {
        const inCenterTrigger = Math.abs(e.clientX - center) <= 90 && distFromBottom <= 14;
        if (inCenterTrigger) {
          if (leaveTimer !== undefined) {
            clearTimeout(leaveTimer);
            leaveTimer = undefined;
          }
          setNearBottom(true);
        }
      } else {
        let inDockArea = false;
        if (dockEl) {
          const rect = dockEl.getBoundingClientRect();
          inDockArea =
            e.clientX >= rect.left - 40 &&
            e.clientX <= rect.right + 40 &&
            e.clientY >= rect.top - 50 &&
            e.clientY <= window.innerHeight;
        } else {
          inDockArea = Math.abs(e.clientX - center) <= 240 && distFromBottom <= 100;
        }

        if (inDockArea) {
          if (leaveTimer !== undefined) {
            clearTimeout(leaveTimer);
            leaveTimer = undefined;
          }
        } else if (leaveTimer === undefined) {
          leaveTimer = window.setTimeout(() => {
            setNearBottom(false);
            leaveTimer = undefined;
          }, 300);
        }
      }
    };

    window.addEventListener("mousemove", handler);
    onCleanup(() => {
      window.removeEventListener("mousemove", handler);
      if (leaveTimer !== undefined) clearTimeout(leaveTimer);
    });
  });

  createEffect(() => {
    if (!pinSelectorOpen()) return;
    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      if (pinInstancesModalOpen()) return;
      if (dockEl && !dockEl.contains(e.target as Node)) {
        setPinSelectorOpen(false);
      }
    };
    const timer: number = window.setTimeout(() => {
      window.addEventListener("mousedown", onMouseDown);
    }, 50);

    onCleanup(() => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", onMouseDown);
    });
  });

  const hidden = () => effectiveDockHidden() && !nearBottom() && !pinSelectorOpen();

  const DockKey = (props: { screens: Screen[]; target: Screen; icon: any; label: string }) => (
    <button
      type="button"
      class={`dock-key ${isActive(props.screens) ? "active" : ""}`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        setActiveScreen(props.target);
        if (props.target !== "mods") setActiveInstanceId(null);
      }}
      data-dock-tip={props.label}
      aria-label={props.label}
    >
      {props.icon}
    </button>
  );

  const loaderLabel = (t: string) => {
    switch (t) {
      case "neoforge": return "NeoForge";
      case "forge": return "Forge";
      case "fabric": return "Fabric";
      case "quilt": return "Quilt";
      case "vanilla": return "Vanilla";
      default: return t;
    }
  };

  const pinnedInstances = () => {
    const list = instances();
    if (!list) return [];
    const ids = pinnedInstanceIds();
    return ids
      .map((id) => list.find((inst) => inst.id === id))
      .filter((inst): inst is NonNullable<typeof inst> => !!inst);
  };

  const openPinned = (id: string) => {
    closePinInstancesModal();
    setActiveInstanceId(id);
    setInitialInstanceTab("content");
    setActiveScreen("mods");
    setPinSelectorOpen(false);
  };

  type CenterMode = "stop" | "create";
  const centerMode = createMemo<CenterMode>(() => (gameRunning() ? "stop" : "create"));

  const createScreens: Screen[] = [
    "create-choose",
    "create-custom",
    "create-modpack",
    "create-import",
  ];

  const isCenterActive = () =>
    centerMode() === "create" ? createScreens.includes(activeScreen()) : false;

  const centerLabel = () => (centerMode() === "stop" ? "Stop Game" : "New Instance");

  const handleCenterClick = async () => {
    if (centerMode() === "create") {
      setActiveScreen("create-choose");
      return;
    }
    try {
      await stopInstance();
      setGameRunning(false);
    } catch (e) {
      showToast({ title: "Stop failed", message: String(e), type: "error" });
    }
  };

  const showSidePagination = () =>
    Boolean(dockPagination()) && !pinSelectorOpen() && paginationPosition() !== "bottom";

  const showBottomPagination = () =>
    Boolean(dockPagination()) && !pinSelectorOpen() && paginationPosition() === "bottom";

  return (
    <>
      {/* Hardware peek notch — visible when dock is auto-hidden */}
      <Show when={effectiveDockHidden() && !pinSelectorOpen()}>
        <div
          class={`dock-notch ${!nearBottom() ? "visible" : ""}`}
          onMouseEnter={() => {
            if (leaveTimer !== undefined) {
              clearTimeout(leaveTimer);
              leaveTimer = undefined;
            }
            setNearBottom(true);
          }}
          onClick={() => setNearBottom(true)}
          data-tip="Show dock"
        />
      </Show>

      {/* Side-mounted pagination when user prefers Left or Right edge */}
      <Show when={showSidePagination()}>
        <div class={`dock-island-wrap pos-${paginationPosition()}`}>
          <DockPaginationIsland />
        </div>
      </Show>

      {/* Unified Floating Chrome Stack (Pagination + 5-Key Pop-Up Dock + Live Downloads Wing) */}
      <div class={`floating-chrome ${hidden() ? "dock-hidden" : ""}`}>
        <Show when={showBottomPagination()}>
          <DockPaginationIsland />
        </Show>

        <div
          class={`dock-shell ${pinSelectorOpen() ? "pin-mode" : ""} ${hidden() ? "dock-hidden" : ""}`}
          ref={dockEl}
        >
          {/* NAV MODE: Compact 2 | 1 | 2 + Dynamic Live Downloads Wing */}
          <Show when={!pinSelectorOpen()}>
            <div class="dock-row">
              <DockKey screens={["home"]} target="home" icon={<IconHome />} label="Home" />
              <DockKey
                screens={isCenterActive() ? ["library"] : ["library", "mods"]}
                target="library"
                icon={<IconGrid />}
                label="Library"
              />

              <div class="dock-divider" />

              <button
                type="button"
                class={`dock-key dock-key--cta ${isCenterActive() ? "active" : ""} ${centerMode() === "stop" ? "dock-key--stop" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleCenterClick}
                data-dock-tip={centerLabel()}
                aria-label={centerLabel()}
              >
                <span class="dock-cta-sheen" aria-hidden="true" />
                <Show when={centerMode() === "create"}>
                  <IconPlus />
                </Show>
                <Show when={centerMode() === "stop"}>
                  <svg viewBox="0 0 24 24" fill="currentColor">
                    <rect x="6" y="6" width="12" height="12" rx="1.5" />
                  </svg>
                </Show>
              </button>

              <div class="dock-divider" />

              <DockKey screens={["skins"]} target="skins" icon={<IconShirt />} label="Skins" />
              <DockKey screens={["settings"]} target="settings" icon={<IconSettings />} label="Settings" />

              {/* Dynamic Live Downloads Wing — expands only while active transfers run */}
              <div class={`dock-dl-wing ${activeDownloadCount() > 0 ? "open" : ""}`}>
                <div class="dock-divider" />
                <button
                  type="button"
                  class={`dock-key ${activeScreen() === "downloads" ? "active" : ""}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setActiveScreen("downloads")}
                  data-dock-tip={`Active Transfers (${activeDownloadCount()})`}
                  aria-label="Active Downloads"
                >
                  <IconDownload />
                  <span class="dl-live-info">{activeDownloadCount()}</span>
                </button>
              </div>
            </div>
          </Show>

          {/* PIN SELECTOR MODE (Ctrl+P) */}
          <Show when={pinSelectorOpen()}>
            <div class="pin-shelf">
              <Show
                when={pinnedInstances().length > 0}
                fallback={
                  <div class="pin-empty-hint">
                    <span class="pin-empty-title">Pin up to {MAX_PINS} instances</span>
                    <span class="pin-empty-sub">Quick-launch favorites from the dock</span>
                  </div>
                }
              >
                <For each={pinnedInstances()}>
                  {(inst) => {
                    const iconSrc = () => resolveAssetUrl(inst.icon);
                    const loader = inst.loader?.type || "vanilla";
                    const tooltip = `${inst.name} · ${inst.game_version} ${loaderLabel(loader)}`;
                    return (
                      <button
                        type="button"
                        class={`pin-key loader-${loader}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => openPinned(inst.id)}
                        data-dock-tip={tooltip}
                      >
                        <span class="pin-badge">
                          <Show
                            when={iconSrc()}
                            fallback={inst.name.trim().charAt(0).toUpperCase() || "?"}
                          >
                            <img
                              src={iconSrc()!}
                              alt=""
                              draggable={false}
                              onError={(e) => {
                                e.currentTarget.style.display = "none";
                              }}
                            />
                          </Show>
                        </span>
                        <span class="pin-key-name">{inst.name}</span>
                      </button>
                    );
                  }}
                </For>
              </Show>

              <div class="dock-divider" />

              <button
                type="button"
                class="dock-key"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => openPinInstancesModal()}
                data-dock-tip="Manage Pins"
                aria-label="Manage Pins"
              >
                <IconPlus />
              </button>
              <button
                type="button"
                class="dock-key"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  closePinInstancesModal();
                  setPinSelectorOpen(false);
                }}
                data-dock-tip="Close Pins (Esc)"
                aria-label="Close Pins"
              >
                <IconX />
              </button>
            </div>
          </Show>
        </div>
      </div>
    </>
  );
};

export default FloatingDock;
