// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, For, Show, batch, createMemo, createSignal, createEffect, onMount, onCleanup } from "solid-js";
import {
  downloads,
  clearDownloadHistory,
  failDownload,
  DownloadEntry,
  isBulkInstall,
  bulkBatchSize,
  bulkDone,
  bulkProgress,
  instances,
  setDockPagination,
  setActiveScreen,
  setActiveInstanceId,
} from "../App";
import { activeInstall, cancelActiveInstall } from "../services/installProgress";
import { activeInstallTask, queuedInstallTasks, cancelQueuedTask } from "../services/modpackQueue";
import {
  IconCheck,
  IconX,
  IconDownload,
  IconCoffee,
  IconPuzzle,
  IconImage,
  IconWand,
  IconLayers,
  IconPackage,
  IconCube,
  IconSearch,
  IconArrowRight,
  IconAlertTriangle,
} from "../components/Icons";
import { resolveAssetUrl } from "../lib/assets";
import { javaVendorOwner } from "../lib/java";
import { loaderLabel } from "../lib/loader";

function getCategoryLabel(category: string): string {
  switch (category) {
    case "instance": return "Instance";
    case "mod": return "Mod";
    case "resourcepack": return "Resource Pack";
    case "shader": return "Shader";
    case "datapack": return "Data Pack";
    case "modpack": return "Modpack";
    case "java": return "Java Runtime";
    default: return "Package";
  }
}

function renderCategoryIcon(category: string) {
  switch (category) {
    case "mod": return <IconPuzzle />;
    case "resourcepack": return <IconImage />;
    case "shader": return <IconWand />;
    case "datapack": return <IconLayers />;
    case "modpack": return <IconPackage />;
    case "instance": return <IconCube />;
    case "java": return <IconCoffee />;
    default: return <IconDownload />;
  }
}

const FILTER_CATEGORIES = [
  { id: "all", label: "All" },
  { id: "mod", label: "Mods" },
  { id: "resourcepack", label: "Resources" },
  { id: "shader", label: "Shaders" },
  { id: "datapack", label: "Datapacks" },
  { id: "modpack", label: "Modpacks" },
  { id: "instance", label: "Instances" },
  { id: "java", label: "Java" },
] as const;

function resolveEntryInstance(dl: DownloadEntry) {
  if (dl.category !== "modpack" && dl.category !== "instance") return undefined;
  const instList = instances() ?? [];
  if (dl.instanceId) {
    const found = instList.find((i) => i.id === dl.instanceId);
    if (found) return found;
  }
  const dlNorm = dl.name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (dlNorm.length === 0) return undefined;
  return instList.find((i) => {
    const instNorm = i.name.toLowerCase().replace(/[^a-z0-9]/g, "");
    return instNorm.length > 0 && (dlNorm.includes(instNorm) || instNorm.includes(dlNorm));
  });
}

function resolveEntryIcon(dl: DownloadEntry, inst?: ReturnType<typeof resolveEntryInstance>) {
  if (inst && inst.icon && inst.icon !== "cube") return resolveAssetUrl(inst.icon);
  const url = dl.iconUrl;
  if (url) {
    if (url.includes("cache\\icons") || url.includes("cache/icons")) return undefined;
    return resolveAssetUrl(url);
  }
  return undefined;
}

function resolveEntryLoader(dl: DownloadEntry, inst?: ReturnType<typeof resolveEntryInstance>): string | undefined {
  const cat = dl.category;
  if (cat === "resourcepack" || cat === "datapack" || cat === "shader" || cat === "java") {
    return undefined;
  }
  if (dl.loader && dl.loader !== "modrinth" && dl.loader !== "curseforge") return dl.loader;
  return inst?.loader?.type ?? undefined;
}

const Downloads: Component = () => {
  const activeDownloads = createMemo(() => downloads().filter((d) => d.status === "downloading"));
  const history = createMemo(() => downloads().filter((d) => d.status !== "downloading"));
  const hasAnyActive = createMemo(() =>
    activeInstall().active || Boolean(activeInstallTask()) || activeDownloads().length > 0
  );

  const [filter, setFilter] = createSignal<string>("all");
  const [onlyFailed, setOnlyFailed] = createSignal(false);
  const [search, setSearch] = createSignal("");
  const [page, setPage] = createSignal(1);
  const [confirmClear, setConfirmClear] = createSignal(false);
  let clearResetTimer: number | undefined;

  const [viewportH, setViewportH] = createSignal(
    typeof window !== "undefined" ? window.innerHeight : 820
  );

  onMount(() => {
    const onResize = () => setViewportH(window.innerHeight);
    window.addEventListener("resize", onResize);
    onCleanup(() => {
      window.removeEventListener("resize", onResize);
      if (clearResetTimer !== undefined) clearTimeout(clearResetTimer);
    });
  });

  const failedCount = createMemo(() => history().filter((d) => d.status === "failed").length);

  // Adaptive row count so every page sits cleanly above the floating dock/pagination bar
  const pageSize = createMemo(() => {
    const reserve = hasAnyActive() ? 420 : 285;
    const avail = Math.max(320, viewportH() - reserve);
    return Math.max(6, Math.min(14, Math.floor(avail / 54)));
  });

  const filteredHistory = createMemo(() => {
    const cat = filter();
    const failOnly = onlyFailed();
    const q = search().trim().toLowerCase();
    return history().filter((d) => {
      if (cat !== "all" && d.category !== cat) return false;
      if (failOnly && d.status !== "failed") return false;
      if (q) {
        const hay = `${d.name} ${d.author ?? ""} ${d.loader ?? ""} ${d.gameVersion ?? ""} ${d.versionNumber ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  const totalPages = createMemo(() => Math.max(1, Math.ceil(filteredHistory().length / pageSize())));

  createEffect(() => {
    const total = totalPages();
    if (page() > total) setPage(total);
  });

  createEffect(() => {
    const total = totalPages();
    if (total > 1) {
      setDockPagination({ current: page(), total, onPageChange: setPage });
    } else {
      setDockPagination(null);
    }
  });
  onCleanup(() => setDockPagination(null));

  const paginatedHistory = createMemo(() => {
    const size = pageSize();
    const start = (page() - 1) * size;
    return filteredHistory().slice(start, start + size);
  });

  const categoryCounts = createMemo(() => {
    const list = history();
    const counts: Record<string, number> = { all: list.length };
    for (const d of list) {
      counts[d.category] = (counts[d.category] ?? 0) + 1;
    }
    return counts;
  });

  const countForCategory = (cat: string) => categoryCounts()[cat] ?? 0;

  const handleClearClick = () => {
    if (!confirmClear()) {
      setConfirmClear(true);
      if (clearResetTimer !== undefined) clearTimeout(clearResetTimer);
      clearResetTimer = window.setTimeout(() => setConfirmClear(false), 3500);
      return;
    }
    if (clearResetTimer !== undefined) {
      clearTimeout(clearResetTimer);
      clearResetTimer = undefined;
    }
    batch(() => {
      setConfirmClear(false);
      setFilter("all");
      setOnlyFailed(false);
      setSearch("");
      setPage(1);
      setDockPagination(null);
      clearDownloadHistory();
    });
  };

  // Active orchestrator install (modpack, instance prep, loader install)
  const activeInstallEntry = () => {
    if (!activeInstall().active) return null;
    const task = activeInstallTask();
    if (task) {
      const found = downloads().find((d) => d.id === task.id);
      if (found) return found;
    }
    const list = activeDownloads();
    if (list.length === 0) return null;

    const activeTitle = activeInstall().title.trim().toLowerCase();
    if (activeTitle) {
      const match = list.find((dl) => {
        const dlName = dl.name.trim().toLowerCase();
        return dlName === activeTitle || activeTitle.includes(dlName) || dlName.includes(activeTitle);
      });
      if (match) return match;
    }
    return null;
  };

  // Active content download (single mod, update, bulk install)
  const activeContentItem = () => {
    if (activeInstall().active) return null;
    const task = activeInstallTask();
    if (task && !task.isOrchestrator) {
      const found = downloads().find((d) => d.id === task.id);
      if (found) return found;
    }
    const list = activeDownloads();
    if (list.length === 0) return null;
    return list[list.length - 1];
  };

  const queuedDownloads = () => {
    const qTasks = queuedInstallTasks();
    if (qTasks.length > 0) {
      return qTasks.map((task) => {
        const found = downloads().find((d) => d.id === task.id);
        if (found) return found;
        const synthetic: DownloadEntry = {
          id: task.id,
          name: task.title,
          category: task.category,
          status: "downloading",
          timestamp: Date.now(),
          iconUrl: task.meta?.iconUrl ?? undefined,
          loader: task.meta?.loader,
          gameVersion: task.meta?.gameVersion,
          versionNumber: task.meta?.versionNumber ?? undefined,
          author: task.meta?.author ?? undefined,
        };
        return synthetic;
      });
    }

    const list = activeDownloads();
    if (activeInstall().active) {
      const currentModpack = activeInstallEntry();
      return currentModpack ? list.filter((dl) => dl.id !== currentModpack.id) : list;
    }
    const currentContent = activeContentItem();
    return currentContent ? list.filter((dl) => dl.id !== currentContent.id) : [];
  };

  const QUEUE_LIMIT = 5;
  const [showAllQueued, setShowAllQueued] = createSignal(false);

  const visibleQueuedDownloads = () => {
    const all = queuedDownloads();
    if (showAllQueued() || all.length <= QUEUE_LIMIT) return all;
    return all.slice(0, QUEUE_LIMIT);
  };

  const hiddenQueueCount = () => {
    const total = queuedDownloads().length;
    return total > QUEUE_LIMIT && !showAllQueued() ? total - QUEUE_LIMIT : 0;
  };

  const totalActiveCount = () => {
    const qCount = queuedDownloads().length;
    const hasActive = activeInstall().active || Boolean(activeContentItem());
    return qCount + (hasActive ? 1 : 0);
  };

  const timeAgo = (ts: number): string => {
    const diff = Date.now() - ts;
    const secs = Math.floor(diff / 1000);
    if (secs < 60) return "just now";
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  };

  const activeIcon = () => {
    const entry = activeInstallEntry();
    const instList = instances() ?? [];
    const activeTitle = (entry?.name || activeInstall().title).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (activeTitle.length > 0) {
      const inst = instList.find((i) => {
        const instNorm = i.name.toLowerCase().replace(/[^a-z0-9]/g, "");
        return instNorm.length > 0 && (activeTitle.includes(instNorm) || instNorm.includes(activeTitle));
      });
      if (inst && inst.icon && inst.icon !== "cube") return resolveAssetUrl(inst.icon);
    }
    const url = entry?.iconUrl;
    if (url) {
      if (url.includes("cache\\icons") || url.includes("cache/icons")) return undefined;
      return resolveAssetUrl(url);
    }
    return undefined;
  };

  const headerSubtitle = () => {
    if (hasAnyActive()) {
      const q = queuedDownloads().length;
      return q > 0
        ? `Transferring packages · ${q} waiting in queue`
        : "Transferring packages in background";
    }
    const total = history().length;
    if (total === 0) return "Package installs, modpacks, and Java runtimes appear here";
    return `${total.toLocaleString()} recorded ${total === 1 ? "install" : "installs"} across your library`;
  };

  return (
    <div class="screen-enter downloads-screen">
      {/* ── Top Header Bar ── */}
      <header class="dl-header">
        <div class="dl-header-left">
          <div class="dl-header-title-row">
            <h1 class="dl-title">Downloads</h1>
            <span
              class="dl-status-pill"
              classList={{
                "dl-status-pill--active": hasAnyActive(),
                "dl-status-pill--idle": !hasAnyActive(),
              }}
            >
              <span class="dl-status-dot" />
              <span>{hasAnyActive() ? `${totalActiveCount()} Active` : "Idle"}</span>
            </span>
          </div>
          <p class="dl-subtitle">{headerSubtitle()}</p>
        </div>

        <div class="dl-header-actions">
          <Show when={history().length > 0}>
            <div class="dl-search-box">
              <span class="dl-search-icon"><IconSearch /></span>
              <input
                type="text"
                class="dl-search-input"
                placeholder="Search history..."
                value={search()}
                onInput={(e) => {
                  setSearch(e.currentTarget.value);
                  setPage(1);
                }}
              />
              <Show when={search().length > 0}>
                <button
                  type="button"
                  class="dl-search-clear"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearch("");
                    setPage(1);
                  }}
                >
                  <IconX />
                </button>
              </Show>
            </div>

            <button
              type="button"
              class={`btn btn--sm dl-clear-btn ${confirmClear() ? "btn--danger" : "btn--subtle"}`}
              onClick={handleClearClick}
              onBlur={() => setConfirmClear(false)}
            >
              {confirmClear() ? "Confirm Clear" : "Clear History"}
            </button>
          </Show>
        </div>
      </header>

      {/* ── Active Transfers & Queue (only mounts when transfers exist) ── */}
      <Show when={hasAnyActive()}>
        <section class="dl-transfers-panel">
          {/* Orchestrator install (modpack, instance prep, loader install) */}
          <Show when={activeInstall().active}>
            <div
              class="dl-active-row"
              classList={{
                "dl-active-done": activeInstall().done,
                "dl-active-cancelling": activeInstall().cancelling,
              }}
            >
              <div class="dl-active-top">
                <div class="dl-active-identity">
                  <div
                    class={`dl-row-icon dl-row-icon--lg dl-cat--${activeInstallEntry()?.category || "download"}`}
                  >
                    <Show
                      when={activeInstall().done}
                      fallback={
                        <Show
                          when={activeIcon()}
                          fallback={renderCategoryIcon(activeInstallEntry()?.category || "download")}
                        >
                          <img src={activeIcon()!} alt="" draggable={false} />
                        </Show>
                      }
                    >
                      <IconCheck />
                    </Show>
                  </div>

                  <div class="dl-active-meta">
                    <div class="dl-active-name-row">
                      <span class="dl-active-name">{activeInstall().title}</span>
                      <Show when={activeInstallEntry()?.author}>
                        <span class="dl-active-author">
                          by{" "}
                          {activeInstallEntry()?.category === "java"
                            ? javaVendorOwner(activeInstallEntry()!.author || "")
                            : activeInstallEntry()!.author}
                        </span>
                      </Show>
                    </div>
                    <div class="dl-active-stage">
                      {activeInstall().done
                        ? activeInstall().message ||
                          (activeInstallEntry()?.category === "java" ? "Installed" : "Ready to play")
                        : activeInstall().message || "Preparing download..."}
                    </div>
                  </div>
                </div>

                <div class="dl-active-controls">
                  <span class="dl-active-pct">
                    {activeInstall().done ? "100%" : `${Math.round(activeInstall().fraction * 100)}%`}
                  </span>
                  <Show when={!activeInstall().done}>
                    <Show
                      when={!activeInstall().cancelling}
                      fallback={<span class="dl-state-tag dl-state-tag--warn">Cancelling</span>}
                    >
                      <button
                        type="button"
                        class="btn btn--sm btn--subtle dl-cancel-btn"
                        onClick={cancelActiveInstall}
                      >
                        Cancel
                      </button>
                    </Show>
                  </Show>
                  <Show when={activeInstall().done}>
                    <span class="dl-state-tag dl-state-tag--ok">Complete</span>
                  </Show>
                </div>
              </div>

              <div class="dl-progress-track">
                <div
                  class="dl-progress-fill"
                  classList={{ done: activeInstall().done }}
                  style={{ width: `${Math.min(activeInstall().fraction * 100, 100)}%` }}
                />
              </div>
            </div>
          </Show>

          {/* Content download (single mod, update, bulk mod install) */}
          <Show when={!activeInstall().active && Boolean(activeContentItem())}>
            <div class="dl-active-row">
              <div class="dl-active-top">
                <div class="dl-active-identity">
                  <div
                    class={`dl-row-icon dl-row-icon--lg dl-cat--${activeContentItem()?.category || "download"}`}
                  >
                    <Show
                      when={activeContentItem()?.iconUrl}
                      fallback={renderCategoryIcon(activeContentItem()?.category || "download")}
                    >
                      <img src={activeContentItem()!.iconUrl!} alt="" draggable={false} />
                    </Show>
                  </div>

                  <div class="dl-active-meta">
                    <div class="dl-active-name-row">
                      <span class="dl-active-name">{activeContentItem()?.name}</span>
                      <Show when={activeContentItem()?.author}>
                        <span class="dl-active-author">by {activeContentItem()?.author}</span>
                      </Show>
                    </div>
                    <div class="dl-active-stage">
                      {isBulkInstall()
                        ? `Installing batch (${bulkDone()} of ${bulkBatchSize()} completed)`
                        : `Downloading and verifying ${getCategoryLabel(activeContentItem()?.category || "")}...`}
                    </div>
                  </div>
                </div>

                <div class="dl-active-controls">
                  <Show when={isBulkInstall()}>
                    <span class="dl-active-pct">{Math.round(bulkProgress() * 100)}%</span>
                  </Show>
                  <span class="dl-state-tag dl-state-tag--accent">Installing</span>
                </div>
              </div>

              <div class="dl-progress-track">
                <div
                  class="dl-progress-fill"
                  classList={{ indeterminate: !isBulkInstall() }}
                  style={isBulkInstall() ? { width: `${Math.min(bulkProgress() * 100, 100)}%` } : undefined}
                />
              </div>
            </div>
          </Show>

          {/* Queued items inside the same unified panel */}
          <Show when={queuedDownloads().length > 0}>
            <div class="dl-queue-section">
              <div class="dl-queue-head">
                <span>Next in Queue</span>
                <span class="dl-queue-count">{queuedDownloads().length}</span>
                <Show when={queuedDownloads().length > QUEUE_LIMIT}>
                  <button
                    type="button"
                    class="dl-queue-toggle"
                    onClick={() => setShowAllQueued(!showAllQueued())}
                  >
                    {showAllQueued()
                      ? `Show top ${QUEUE_LIMIT}`
                      : `Show all (${queuedDownloads().length})`}
                  </button>
                </Show>
              </div>

              <div class="dl-queue-rows">
                <For each={visibleQueuedDownloads()}>
                  {(dl, index) => <QueuedTransferRow entry={dl} position={index() + 1} />}
                </For>
                <Show when={hiddenQueueCount() > 0}>
                  <div class="dl-queue-more">
                    +{hiddenQueueCount()} more {hiddenQueueCount() === 1 ? "package" : "packages"} waiting
                  </div>
                </Show>
              </div>
            </div>
          </Show>
        </section>
      </Show>

      {/* ── Filter Bar & History Ledger ── */}
      <Show
        when={history().length > 0}
        fallback={
          <div class="dl-empty-wrap">
            <div class="dl-empty-stage">
              <div class="dl-empty-icon">
                <IconDownload />
              </div>
              <div class="dl-empty-title">No transfer history yet</div>
              <p class="dl-empty-desc">
                Mods, shaders, resource packs, modpacks, and Java runtimes you install will be recorded here.
              </p>
              <div class="dl-empty-actions">
                <button
                  type="button"
                  class="btn btn--sm btn--primary"
                  onClick={() => setActiveScreen("create-modpack")}
                >
                  Browse Modpacks
                </button>
                <button
                  type="button"
                  class="btn btn--sm btn--neutral"
                  onClick={() => setActiveScreen("library")}
                >
                  Open Library
                </button>
              </div>
            </div>
          </div>
        }
      >
        <div class="dl-toolbar">
          <div class="dl-toolbar-left">
            <div class="segmented dl-segmented">
              <For each={FILTER_CATEGORIES}>
                {(cat) => {
                  const count = () => countForCategory(cat.id);
                  return (
                    <button
                      type="button"
                      class="seg-btn"
                      classList={{
                        active: filter() === cat.id,
                        "seg-btn--muted": count() === 0 && filter() !== cat.id,
                      }}
                      onClick={() => {
                        setFilter(cat.id);
                        setPage(1);
                      }}
                    >
                      <span>{cat.label}</span>
                      <span class="dl-seg-count">{count()}</span>
                    </button>
                  );
                }}
              </For>
            </div>

            <Show when={failedCount() > 0}>
              <button
                type="button"
                class="dl-failed-chip"
                classList={{ active: onlyFailed() }}
                onClick={() => {
                  setOnlyFailed((v) => !v);
                  setPage(1);
                }}
              >
                <IconAlertTriangle />
                <span>Failed ({failedCount()})</span>
              </button>
            </Show>
          </div>

          <Show when={filteredHistory().length > 0}>
            <span class="dl-range-label">
              {(page() - 1) * pageSize() + 1}–{Math.min(page() * pageSize(), filteredHistory().length)} of{" "}
              {filteredHistory().length}
            </span>
          </Show>
        </div>

        <Show
          when={filteredHistory().length > 0}
          fallback={
            <div class="dl-empty-stage dl-empty-stage--compact">
              <div class="dl-empty-title">No matching transfers</div>
              <p class="dl-empty-desc">
                {search().trim()
                  ? `Nothing matched "${search().trim()}".`
                  : "No recorded installs in this filter."}
              </p>
              <button
                type="button"
                class="btn btn--sm btn--neutral"
                onClick={() => {
                  setFilter("all");
                  setOnlyFailed(false);
                  setSearch("");
                  setPage(1);
                }}
              >
                Reset Filters
              </button>
            </div>
          }
        >
          <div class="dl-ledger">
            <div class="dl-ledger-head">
              <span>Package</span>
              <span class="dl-col-type">Type</span>
              <span class="dl-col-target">Target</span>
              <span class="dl-col-ver">Version</span>
              <span class="dl-col-status">Status</span>
            </div>

            <div class="dl-ledger-rows">
              <For each={paginatedHistory()}>
                {(dl) => <HistoryRow entry={dl} timeAgo={timeAgo} />}
              </For>
            </div>
          </div>
        </Show>
      </Show>
    </div>
  );
};

/** Compact queued row inside the Active Transfers panel. */
const QueuedTransferRow: Component<{ entry: DownloadEntry; position: number }> = (props) => {
  const dl = () => props.entry;
  const inst = createMemo(() => resolveEntryInstance(dl()));
  const icon = () => resolveEntryIcon(dl(), inst());
  const [imgFailed, setImgFailed] = createSignal(false);
  const name = () => inst()?.name || dl().name;
  const loader = () => resolveEntryLoader(dl(), inst());
  const gameVersion = () => dl().gameVersion || inst()?.game_version;

  const handleCancel = (e: MouseEvent) => {
    e.stopPropagation();
    const handled = cancelQueuedTask(dl().id);
    if (!handled) failDownload(dl().id, "Install cancelled");
  };

  return (
    <div class="dl-queue-row">
      <span class="dl-queue-pos">#{props.position}</span>
      <div class={`dl-row-icon dl-cat--${dl().category}`}>
        <Show when={icon() && !imgFailed()} fallback={renderCategoryIcon(dl().category)}>
          <img
            src={icon()!}
            alt=""
            draggable={false}
            onError={(e) => {
              const fallback = dl().iconUrl?.startsWith("http") ? dl().iconUrl : undefined;
              if (fallback && e.currentTarget.src !== fallback) {
                e.currentTarget.src = fallback;
              } else {
                setImgFailed(true);
              }
            }}
          />
        </Show>
      </div>
      <div class="dl-queue-row-main">
        <span class="dl-row-name">{name()}</span>
        <span class="dl-queue-row-sub">
          {getCategoryLabel(dl().category)}
          <Show when={loader()}> · {loaderLabel(loader()!)}</Show>
          <Show when={gameVersion() && dl().category !== "java"}> {gameVersion()}</Show>
        </span>
      </div>
      <button type="button" class="btn btn--sm btn--subtle dl-cancel-btn" onClick={handleCancel}>
        Cancel
      </button>
    </div>
  );
};

/** Structured ledger row for a completed or failed transfer. */
const HistoryRow: Component<{ entry: DownloadEntry; timeAgo: (ts: number) => string }> = (props) => {
  const dl = () => props.entry;
  const failed = () => dl().status === "failed";
  const inst = createMemo(() => resolveEntryInstance(dl()));
  const icon = () => resolveEntryIcon(dl(), inst());
  const [imgFailed, setImgFailed] = createSignal(false);
  const name = () => inst()?.name || dl().name;
  const loader = () => resolveEntryLoader(dl(), inst());
  const gameVersion = () => (dl().category === "java" ? undefined : dl().gameVersion || inst()?.game_version);
  const versionNumber = () => dl().versionNumber || inst()?.source_version || undefined;

  const authorText = () => {
    if (!dl().author) return null;
    return dl().category === "java" ? javaVendorOwner(dl().author!) : dl().author!;
  };

  const openLinkedInstance = () => {
    const linked = inst();
    if (!linked) return;
    setActiveInstanceId(linked.id);
    setActiveScreen("mods");
  };

  return (
    <div
      class="dl-row"
      classList={{
        "dl-row--failed": failed(),
        "dl-row--clickable": Boolean(inst()),
      }}
      role={inst() ? "button" : undefined}
      tabIndex={inst() ? 0 : undefined}
      onClick={openLinkedInstance}
      onKeyDown={(e) => {
        if (inst() && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          openLinkedInstance();
        }
      }}
    >
      {/* Col 1: Icon + Name + Author */}
      <div class="dl-col-pkg">
        <div class={`dl-row-icon dl-cat--${dl().category}`}>
          <Show when={icon() && !imgFailed()} fallback={renderCategoryIcon(dl().category)}>
            <img
              src={icon()!}
              alt=""
              draggable={false}
              onError={(e) => {
                const fallback = dl().iconUrl?.startsWith("http") ? dl().iconUrl : undefined;
                if (fallback && e.currentTarget.src !== fallback) {
                  e.currentTarget.src = fallback;
                } else {
                  setImgFailed(true);
                }
              }}
            />
          </Show>
        </div>
        <div class="dl-row-title-wrap">
          <span class="dl-row-name">{name()}</span>
          <Show when={authorText()}>
            <span class="dl-row-author">by {authorText()}</span>
          </Show>
        </div>
      </div>

      {/* Col 2: Category */}
      <div class="dl-col-type">
        <span class={`dl-type-tag dl-type--${dl().category}`}>
          <span class="dl-type-dot" />
          <span>{getCategoryLabel(dl().category)}</span>
        </span>
      </div>

      {/* Col 3: Target Loader & Minecraft Version */}
      <div class="dl-col-target">
        <Show
          when={loader() || gameVersion()}
          fallback={<span class="dl-cell-empty">—</span>}
        >
          <Show when={loader()}>
            <span class={`dl-loader-text dl-loader--${loader()}`}>
              {loaderLabel(loader()!)}
            </span>
          </Show>
          <Show when={loader() && gameVersion()}>
            <span class="dl-target-sep">·</span>
          </Show>
          <Show when={gameVersion()}>
            <span class="dl-mc-ver">{gameVersion()}</span>
          </Show>
        </Show>
      </div>

      {/* Col 4: Version Number */}
      <div class="dl-col-ver">
        <Show when={versionNumber()} fallback={<span class="dl-cell-empty">—</span>}>
          <span class="dl-ver-wrap tip-left" data-tip={versionNumber()!}>
            <span class="dl-ver-text">{versionNumber()}</span>
          </span>
        </Show>
      </div>

      {/* Col 5: Status & Relative Timestamp */}
      <div class="dl-col-status">
        <Show
          when={!failed()}
          fallback={
            <span class="dl-row-state dl-row-state--failed">
              <IconX />
              <span>Failed</span>
            </span>
          }
        >
          <span class="dl-row-time">{props.timeAgo(dl().timestamp)}</span>
          <Show
            when={inst()}
            fallback={
              <span class="dl-row-check" aria-label="Installed">
                <IconCheck />
              </span>
            }
          >
            <span class="dl-row-jump tip-right" data-tip="Open instance">
              <IconArrowRight />
            </span>
          </Show>
        </Show>
      </div>
    </div>
  );
};

export default Downloads;
