// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createResource, createEffect, onCleanup, For, Show, createMemo } from "solid-js";
import { Portal } from "solid-js/web";
import {
  setActiveScreen,
  refetchInstances,
  refreshPinnedInstanceIds,
  showToast,
  trackDownload,
  completeDownload,
  failDownload,
} from "../App";
import {
  getGameVersions,
  getFabricLoaderVersions,
  getFabricGameVersions,
  getQuiltLoaderVersions,
  getQuiltGameVersions,
  getNeoforgeVersions,
  getNeoforgeGameVersions,
  getForgeVersions,
  getForgeGameVersions,
  createInstance,
  prepareInstance,
  getSettings,
  companionSupportedVersions,
  FabricVersion,
} from "../ipc/commands";
import { loaderBadgeClass, loaderLabel } from "../lib/loader";
import {
  IconCube,
  IconLayers,
  IconBolt,
  IconAnvil,
  IconPuzzle,
  IconAlertTriangle,
  IconPlus,
  IconX,
  IconChevronDown,
  IconCheck,
  IconArrowLeft,
} from "../components/Icons";

interface LoaderOption {
  id: "vanilla" | "fabric" | "neoforge" | "forge" | "quilt";
  name: string;
  desc: string;
  icon: () => any;
}

const LOADER_OPTIONS: LoaderOption[] = [
  { id: "vanilla", name: "Vanilla", desc: "Official client", icon: () => <IconCube /> },
  { id: "fabric", name: "Fabric", desc: "Fast & modular", icon: () => <IconLayers /> },
  { id: "neoforge", name: "NeoForge", desc: "Modern Forge fork", icon: () => <IconBolt /> },
  { id: "forge", name: "Forge", desc: "Classic modding", icon: () => <IconAnvil /> },
  { id: "quilt", name: "Quilt", desc: "Fabric-compatible", icon: () => <IconPuzzle /> },
];

function renderLoaderIcon(id: string) {
  switch (id) {
    case "fabric": return <IconLayers />;
    case "neoforge": return <IconBolt />;
    case "forge": return <IconAnvil />;
    case "quilt": return <IconPuzzle />;
    default: return <IconCube />;
  }
}

const CreateCustom: Component = () => {
  const [name, setName] = createSignal("");
  const [loader, setLoader] = createSignal<LoaderOption["id"]>("fabric");
  const [gameVersion, setGameVersion] = createSignal("");
  const [customLoaderVersion, setCustomLoaderVersion] = createSignal<string | null>(null);
  const [creating, setCreating] = createSignal(false);

  // Searchable portal dropdown state (Minecraft version)
  const [versionDropOpen, setVersionDropOpen] = createSignal(false);
  const [versionQuery, setVersionQuery] = createSignal("");
  const [triggerRect, setTriggerRect] = createSignal<DOMRect | null>(null);
  let triggerEl: HTMLDivElement | undefined;
  let panelEl: HTMLDivElement | undefined;

  // Searchable portal dropdown state (Loader build)
  const [loaderDropOpen, setLoaderDropOpen] = createSignal(false);
  const [loaderQuery, setLoaderQuery] = createSignal("");
  const [loaderTriggerRect, setLoaderTriggerRect] = createSignal<DOMRect | null>(null);
  let loaderTriggerEl: HTMLDivElement | undefined;
  let loaderPanelEl: HTMLDivElement | undefined;

  const updateRect = () => { if (triggerEl) setTriggerRect(triggerEl.getBoundingClientRect()); };
  const toggleVersionDrop = () => {
    if (versionDropOpen()) { setVersionDropOpen(false); return; }
    setVersionQuery("");
    updateRect();
    setLoaderDropOpen(false);
    setVersionDropOpen(true);
  };

  const updateLoaderRect = () => { if (loaderTriggerEl) setLoaderTriggerRect(loaderTriggerEl.getBoundingClientRect()); };
  const toggleLoaderDrop = () => {
    if (loaderDropOpen()) { setLoaderDropOpen(false); return; }
    setLoaderQuery("");
    updateLoaderRect();
    setVersionDropOpen(false);
    setLoaderDropOpen(true);
  };

  const makePanelStyle = (r: DOMRect | null) => {
    if (!r) return "";
    if (r.bottom < 0 || r.top > window.innerHeight) return "display:none;";
    const margin = 4;
    const spaceBelow = window.innerHeight - r.bottom;
    const spaceAbove = r.top;
    const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
    const availableSpace = (openAbove ? spaceAbove : spaceBelow) - margin - 8;
    const maxH = Math.max(80, Math.min(300, Math.floor(availableSpace)));
    const vert = openAbove
      ? `top:auto;bottom:${Math.round(window.innerHeight - r.top + margin)}px`
      : `top:${Math.round(r.bottom + margin)}px;bottom:auto`;
    const panelWidth = Math.min(Math.round(r.width), window.innerWidth - 16);
    const panelLeft = Math.max(8, Math.min(Math.round(r.left), window.innerWidth - panelWidth - 8));
    return `position:fixed;left:${panelLeft}px;width:${panelWidth}px;${vert};max-height:${maxH}px;`;
  };

  const panelStyle = () => makePanelStyle(triggerRect());
  const loaderPanelStyle = () => makePanelStyle(loaderTriggerRect());

  createEffect(() => {
    if (!versionDropOpen() && !loaderDropOpen()) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (versionDropOpen() && !panelEl?.contains(t) && !triggerEl?.contains(t)) {
        setVersionDropOpen(false);
      }
      if (loaderDropOpen() && !loaderPanelEl?.contains(t) && !loaderTriggerEl?.contains(t)) {
        setLoaderDropOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setVersionDropOpen(false);
        setLoaderDropOpen(false);
      }
    };
    const onReposition = () => {
      updateRect();
      updateLoaderRect();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    onCleanup(() => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    });
  });

  // Remote version manifests (fetched lazily per active loader and cached in commands.ts)
  const [versions] = createResource(async () => {
    const settings = await getSettings();
    return getGameVersions(settings.show_snapshots);
  });
  const [fabricVersions] = createResource(() => loader() === "fabric", getFabricLoaderVersions);
  const [fabricGameVersions] = createResource(() => loader() === "fabric", getFabricGameVersions);
  const [quiltVersions] = createResource(() => loader() === "quilt", getQuiltLoaderVersions);
  const [quiltGameVersions] = createResource(() => loader() === "quilt", getQuiltGameVersions);
  const [neoforgeGameVersions] = createResource(() => loader() === "neoforge", getNeoforgeGameVersions);
  const [forgeGameVersions] = createResource(() => loader() === "forge", getForgeGameVersions);
  const [companionVersions] = createResource(
    () => loader(),
    (l) => (l === "vanilla" ? Promise.resolve([]) : companionSupportedVersions(l))
  );

  const isCompanionSupported = (id: string) =>
    loader() !== "vanilla" && !!id && (companionVersions() || []).includes(id);

  const gameVersionList = () => {
    const all = versions() || [];
    const l = loader();
    if (l === "vanilla") return all;
    if (l === "fabric") { const s = fabricGameVersions() || []; return s.length ? all.filter((v) => s.includes(v.id)) : all; }
    if (l === "neoforge") { const s = neoforgeGameVersions() || []; return s.length ? all.filter((v) => s.includes(v.id)) : all; }
    if (l === "forge") { const s = forgeGameVersions() || []; return s.length ? all.filter((v) => s.includes(v.id)) : all; }
    if (l === "quilt") { const s = quiltGameVersions() || []; return s.length ? all.filter((v) => s.includes(v.id)) : all; }
    return all;
  };

  const selectedGameVersion = () => {
    const list = gameVersionList();
    if (!list.length) return gameVersion() || "";
    const chosen = gameVersion();
    if (chosen && list.some((v) => v.id === chosen)) return chosen;
    return list[0].id;
  };

  const isLegacyVersion = () => {
    const gv = selectedGameVersion();
    const parts = gv.split(".");
    if (parts[0] !== "1") return false;
    if (parts.length < 2) return true;
    return parseInt(parts[1], 10) < 14;
  };

  const latestVersionId = () => {
    const l = gameVersionList();
    return l.length > 0 ? l[0].id : "";
  };

  const filteredVersions = () => {
    const q = versionQuery().trim().toLowerCase();
    const all = gameVersionList();
    return q ? all.filter((v) => v.id.toLowerCase().includes(q)) : all;
  };

  const [neoforgeVersions] = createResource(
    () => (loader() === "neoforge" ? selectedGameVersion() || false : false),
    (gv) => getNeoforgeVersions(gv)
  );
  const [forgeVersions] = createResource(
    () => (loader() === "forge" ? selectedGameVersion() || false : false),
    (gv) => getForgeVersions(gv)
  );

  const isLoaderLoading = () => {
    const l = loader();
    if (l === "fabric") return fabricVersions.loading;
    if (l === "quilt") return quiltVersions.loading;
    if (l === "neoforge") return neoforgeVersions.loading;
    if (l === "forge") return forgeVersions.loading;
    return false;
  };

  const availableLoaderVersions = createMemo((): FabricVersion[] => {
    const l = loader();
    if (l === "fabric") return fabricVersions() || [];
    if (l === "quilt") return quiltVersions() || [];
    if (l === "neoforge") return neoforgeVersions() || [];
    if (l === "forge") return forgeVersions() || [];
    return [];
  });

  const formatLoaderVersionDisplay = (ver: string) => {
    const l = loader();
    const gv = selectedGameVersion();
    if (l === "forge" && ver.startsWith(`${gv}-`)) {
      let clean = ver.slice(gv.length + 1);
      if (clean.endsWith(`-${gv}`)) {
        clean = clean.slice(0, clean.length - gv.length - 1);
      }
      return clean;
    }
    return ver;
  };

  const loaderVersion = () => {
    const list = availableLoaderVersions();
    if (!list.length) return null;
    const custom = customLoaderVersion();
    if (custom && list.some((v) => v.version === custom)) return custom;
    return list[0].version;
  };

  const isRecommendedLoaderVersion = () => {
    const list = availableLoaderVersions();
    if (!list.length) return true;
    const cur = loaderVersion();
    return !cur || cur === list[0].version;
  };

  const filteredLoaderVersions = () => {
    const q = loaderQuery().trim().toLowerCase();
    const all = availableLoaderVersions();
    if (!q) return all;
    return all.filter((v) => {
      const display = formatLoaderVersionDisplay(v.version).toLowerCase();
      return v.version.toLowerCase().includes(q) || display.includes(q);
    });
  };

  const suggestedName = createMemo(() => {
    const l = loaderLabel(loader());
    const v = selectedGameVersion();
    return v ? `${l} ${v}` : l;
  });

  const canCreate = () =>
    !creating() && !!selectedGameVersion() && (loader() === "vanilla" || !!loaderVersion());

  const selectLoader = (id: LoaderOption["id"]) => {
    setLoader(id);
    setGameVersion("");
    setCustomLoaderVersion(null);
    setVersionDropOpen(false);
    setLoaderDropOpen(false);
  };

  const handleCreate = async () => {
    const instanceName = name().trim() || suggestedName();
    if (!instanceName || !canCreate()) return;
    setCreating(true);

    let dlId: string | null = null;
    try {
      const instance = await createInstance({
        name: instanceName,
        game_version: selectedGameVersion(),
        loader_type: loader(),
        loader_version: loader() === "vanilla" ? null : loaderVersion() || null,
        icon: null,
        memory_max_mb: 4096,
      });

      dlId = trackDownload(instanceName, "instance", {
        instanceId: instance.id,
        loader: loader(),
        gameVersion: selectedGameVersion(),
      });

      await refetchInstances();
      refreshPinnedInstanceIds().catch(() => {});
      setActiveScreen("library");

      prepareInstance(instance.id)
        .then(() => {
          if (dlId) {
            completeDownload(dlId, instanceName, undefined, {
              instanceId: instance.id,
              loader: instance.loader?.type,
              gameVersion: instance.game_version,
            });
          }
          refetchInstances();
        })
        .catch((e) => {
          if (dlId) {
            failDownload(dlId, String(e));
          } else {
            showToast({ title: "Install failed", message: String(e), type: "error", autoCloseMs: 8000 });
          }
          refetchInstances();
        });
    } catch (e) {
      console.error("Failed to create instance:", e);
      if (dlId) {
        failDownload(dlId, String(e));
      } else {
        showToast({ title: "Creation failed", message: String(e), type: "error", autoCloseMs: 8000 });
      }
    } finally {
      setCreating(false);
    }
  };

  return (
    <div class="screen-enter setup-screen">
      {/* ── Header ── */}
      <header class="setup-header">
        <div class="setup-header-left">
          <button
            type="button"
            class="btn btn--sm btn--subtle setup-back-btn"
            onClick={() => setActiveScreen("create-choose")}
          >
            <IconArrowLeft />
            <span>Back</span>
          </button>
          <div class="setup-title-group">
            <h1 class="setup-title">Custom Setup</h1>
            <p class="setup-subtitle">Configure a fresh Minecraft instance with your loader and version</p>
          </div>
        </div>

        <span
          class="setup-status-pill"
          classList={{
            "setup-status-pill--ready": canCreate(),
            "setup-status-pill--warn": !canCreate() && !isLoaderLoading() && loader() !== "vanilla" && !!selectedGameVersion(),
          }}
        >
          <span class="setup-status-dot" />
          <span>
            {canCreate()
              ? "Ready"
              : isLoaderLoading() || !selectedGameVersion()
                ? "Resolving"
                : "Unsupported"}
          </span>
        </span>
      </header>

      {/* ── Two-Column Flush-Bottom Workbench ── */}
      <div class="setup-layout">
        {/* Left: Unified Banded Configuration Panel */}
        <div class="setup-workbench">
          {/* Band 1: Instance Name */}
          <section class="setup-band">
            <div class="setup-band-head">
              <span class="setup-card-label">Instance Name</span>
              <span class="setup-card-meta">Optional · defaults to {suggestedName()}</span>
            </div>
            <div class="setup-name-field">
              <input
                type="text"
                class="field-control field-control--text setup-name-input"
                placeholder={suggestedName()}
                value={name()}
                onInput={(e) => setName(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && canCreate()) {
                    e.preventDefault();
                    handleCreate();
                  }
                }}
              />
              <Show when={name().length > 0}>
                <button
                  type="button"
                  class="setup-input-clear tip-right"
                  data-tip="Reset to default name"
                  aria-label="Clear instance name"
                  onClick={() => setName("")}
                >
                  <IconX />
                </button>
              </Show>
            </div>
          </section>

          {/* Band 2: Mod Loader Strip */}
          <section class="setup-band">
            <div class="setup-band-head">
              <span class="setup-card-label">Mod Loader</span>
            </div>

            <div class="setup-loader-strip" role="radiogroup" aria-label="Mod loader">
              <For each={LOADER_OPTIONS}>
                {(item) => {
                  const selected = () => loader() === item.id;
                  return (
                    <div
                      class={`setup-loader-tile setup-loader-tile--${item.id}`}
                      classList={{ selected: selected() }}
                      role="radio"
                      aria-checked={selected()}
                      tabIndex={0}
                      onClick={() => selectLoader(item.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          selectLoader(item.id);
                        }
                      }}
                    >
                      <div class={`setup-loader-icon setup-loader-icon--${item.id}`}>
                        {item.icon()}
                      </div>
                      <div class="setup-loader-text">
                        <span class="setup-loader-name">{item.name}</span>
                        <span class="setup-loader-desc">{item.desc}</span>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </section>

          {/* Band 3: Version & Runtime (stretches to match right dock bottom) */}
          <section class="setup-band setup-band--grow">
            <div class="setup-band-head">
              <span class="setup-card-label">Version &amp; Runtime</span>
            </div>

            <div
              class="setup-version-grid"
              classList={{ "setup-version-grid--single": loader() === "vanilla" }}
            >
              {/* Minecraft Version */}
              <div class="setup-field">
                <span class="setup-field-label">Minecraft Version</span>
                <Show
                  when={gameVersionList().length > 0}
                  fallback={<div class="setup-field-loading">Loading versions...</div>}
                >
                  <div class="custom-dropdown" style="--dropdown-height:var(--control-height-md)">
                    <div class="custom-dropdown-selected" ref={triggerEl} onClick={toggleVersionDrop}>
                      <span class="setup-dd-value">
                        {selectedGameVersion() || "Select version"}
                        {latestVersionId() === selectedGameVersion() ? " (latest)" : ""}
                      </span>
                      <Show when={isCompanionSupported(selectedGameVersion())}>
                        <span class="companion-tag">
                          <img class="companion-version-mark" src="/logo.png" alt="" draggable={false} />
                          Companion
                        </span>
                      </Show>
                      <span class="custom-dropdown-arrow" classList={{ open: versionDropOpen() }}>
                        <IconChevronDown />
                      </span>
                    </div>
                    <Show when={versionDropOpen()}>
                      <Portal>
                        <div
                          class="custom-dropdown-options custom-dropdown-options--floating"
                          ref={panelEl}
                          style={panelStyle()}
                        >
                          <input
                            class="custom-dropdown-search"
                            placeholder="Search versions..."
                            value={versionQuery()}
                            onInput={(e) => setVersionQuery(e.currentTarget.value)}
                            ref={(el) => setTimeout(() => el.focus(), 0)}
                          />
                          <div class="custom-dropdown-scroll">
                            <For each={filteredVersions()}>
                              {(v) => (
                                <div
                                  class="custom-dropdown-option"
                                  classList={{ selected: selectedGameVersion() === v.id }}
                                  onClick={() => {
                                    setGameVersion(v.id);
                                    setCustomLoaderVersion(null);
                                    setVersionDropOpen(false);
                                  }}
                                >
                                  <span>
                                    {v.id}
                                    {latestVersionId() === v.id ? " (latest)" : ""}
                                  </span>
                                  <Show when={isCompanionSupported(v.id)}>
                                    <span
                                      class="tip-right"
                                      data-tip="Vermeil Companion supported"
                                      style="display:inline-flex;align-items:center;"
                                    >
                                      <img
                                        class="companion-version-mark"
                                        src="/logo.png"
                                        alt=""
                                        draggable={false}
                                      />
                                    </span>
                                  </Show>
                                </div>
                              )}
                            </For>
                            <Show when={filteredVersions().length === 0}>
                              <div class="custom-dropdown-empty">No versions match "{versionQuery()}"</div>
                            </Show>
                          </div>
                        </div>
                      </Portal>
                    </Show>
                  </div>
                </Show>
              </div>

              {/* Loader Build (when modded) */}
              <Show when={loader() !== "vanilla"}>
                <div class="setup-field">
                  <span class="setup-field-label">{loaderLabel(loader())} Build</span>
                  <Show
                    when={availableLoaderVersions().length > 0}
                    fallback={
                      <Show
                        when={isLoaderLoading()}
                        fallback={
                          <div class="setup-field-warn">
                            <IconAlertTriangle />
                            <span>No {loaderLabel(loader())} builds for {selectedGameVersion()}</span>
                          </div>
                        }
                      >
                        <div class="setup-field-loading">Resolving {loaderLabel(loader())} builds...</div>
                      </Show>
                    }
                  >
                    <div class="custom-dropdown" style="--dropdown-height:var(--control-height-md)">
                      <div class="custom-dropdown-selected" ref={loaderTriggerEl} onClick={toggleLoaderDrop}>
                        <span class="setup-dd-value">
                          <span class="setup-dd-mono">
                            {loader() === "fabric" && isLegacyVersion() ? "Legacy " : ""}
                            {formatLoaderVersionDisplay(loaderVersion() || "")}
                          </span>
                          <Show when={isRecommendedLoaderVersion()}>
                            <span class="loader-item-badge loader-item-badge--recommended">Recommended</span>
                          </Show>
                        </span>
                        <span class="custom-dropdown-arrow" classList={{ open: loaderDropOpen() }}>
                          <IconChevronDown />
                        </span>
                      </div>
                      <Show when={loaderDropOpen()}>
                        <Portal>
                          <div
                            class="custom-dropdown-options custom-dropdown-options--floating"
                            ref={loaderPanelEl}
                            style={loaderPanelStyle()}
                          >
                            <input
                              class="custom-dropdown-search"
                              placeholder={`Search ${loaderLabel(loader())} builds...`}
                              value={loaderQuery()}
                              onInput={(e) => setLoaderQuery(e.currentTarget.value)}
                              ref={(el) => setTimeout(() => el.focus(), 0)}
                            />
                            <div class="custom-dropdown-scroll">
                              <For each={filteredLoaderVersions()}>
                                {(v, idx) => {
                                  const isSelected = () => loaderVersion() === v.version;
                                  const isTop = () => idx() === 0;
                                  return (
                                    <div
                                      class="custom-dropdown-option setup-loader-opt"
                                      classList={{ selected: isSelected() }}
                                      onClick={() => {
                                        setCustomLoaderVersion(v.version);
                                        setLoaderDropOpen(false);
                                      }}
                                    >
                                      <span class="setup-dd-mono">{formatLoaderVersionDisplay(v.version)}</span>
                                      <span class="setup-loader-opt-badges">
                                        <Show when={isTop()}>
                                          <span class="loader-item-badge loader-item-badge--recommended">Latest</span>
                                        </Show>
                                        <Show when={!v.stable}>
                                          <span class="loader-item-badge loader-item-badge--beta">Beta</span>
                                        </Show>
                                        <Show when={v.stable && !isTop()}>
                                          <span class="loader-item-badge loader-item-badge--stable">Stable</span>
                                        </Show>
                                      </span>
                                    </div>
                                  );
                                }}
                              </For>
                              <Show when={filteredLoaderVersions().length === 0}>
                                <div class="custom-dropdown-empty">No builds match "{loaderQuery()}"</div>
                              </Show>
                            </div>
                          </div>
                        </Portal>
                      </Show>
                    </div>
                  </Show>
                </div>
              </Show>
            </div>

            {/* Bottom-anchored runtime note (keeps bottom baseline consistent) */}
            <div class="setup-band-footer">
              <Show
                when={isCompanionSupported(selectedGameVersion())}
                fallback={
                  <div class="imp-inline-tip">
                    <span>
                      <strong>Isolated Sandbox:</strong> Creates a clean <code>.minecraft/</code> directory
                      with dedicated mods, configs, and world saves.
                    </span>
                  </div>
                }
              >
                <div class="setup-companion-strip">
                  <img src="/logo.png" alt="" draggable={false} />
                  <span>
                    <strong>Vermeil Companion Mod</strong> supported — in-game skin sync and telemetry auto-enabled.
                  </span>
                </div>
              </Show>
            </div>
          </section>
        </div>

        {/* Right: Flush-Height Cartridge Preview & Action Dock */}
        <aside class="setup-sidebar">
          <div class="setup-summary-card">
            {/* Library-matched Cartridge Preview */}
            <div class={`setup-preview-cartridge setup-preview-cartridge--${loader()}`}>
              <div class="setup-preview-banner">
                <div class={`setup-preview-icon setup-loader-icon--${loader()}`}>
                  {renderLoaderIcon(loader())}
                </div>
                <div class="setup-preview-pills">
                  <Show when={isCompanionSupported(selectedGameVersion())}>
                    <span class="setup-preview-comp tip-right" data-tip="Companion mod included">
                      <img src="/logo.png" alt="" draggable={false} />
                    </span>
                  </Show>
                  <span class={`badge ${loaderBadgeClass(loader())}`}>
                    {loaderLabel(loader())} {selectedGameVersion() || "..."}
                  </span>
                </div>
              </div>
              <div class="setup-preview-body">
                <div class="setup-preview-name">{name().trim() || suggestedName() || "New Instance"}</div>
                <div class="setup-preview-sub">Fresh instance · Isolated .minecraft</div>
              </div>
            </div>

            {/* Compact Spec Readout */}
            <div class="setup-spec-list">
              <div class="setup-spec-row">
                <span class="setup-spec-k">Minecraft</span>
                <span class="setup-spec-v">{selectedGameVersion() || "Resolving..."}</span>
              </div>
              <div class="setup-spec-row">
                <span class="setup-spec-k">Loader</span>
                <span class={`setup-spec-v setup-spec-v--${loader()}`}>{loaderLabel(loader())}</span>
              </div>
              <Show when={loader() !== "vanilla"}>
                <div class="setup-spec-row">
                  <span class="setup-spec-k">Build</span>
                  <span
                    class="setup-spec-v"
                    classList={{ "setup-spec-v--warn": !loaderVersion() && !isLoaderLoading() }}
                  >
                    {loaderVersion()
                      ? `${loader() === "fabric" && isLegacyVersion() ? "Legacy " : ""}${formatLoaderVersionDisplay(loaderVersion()!)}`
                      : isLoaderLoading()
                        ? "Resolving..."
                        : "Unavailable"}
                  </span>
                </div>
              </Show>
              <div class="setup-spec-row">
                <span class="setup-spec-k">Companion</span>
                <span
                  class="setup-spec-v"
                  classList={{
                    "setup-spec-v--ok": isCompanionSupported(selectedGameVersion()),
                    "setup-spec-v--muted": !isCompanionSupported(selectedGameVersion()),
                  }}
                >
                  <Show when={isCompanionSupported(selectedGameVersion())} fallback="Not available">
                    <IconCheck /> Included
                  </Show>
                </span>
              </div>
              <div class="setup-spec-row">
                <span class="setup-spec-k">Memory</span>
                <span class="setup-spec-v">4096 MB</span>
              </div>
            </div>

            {/* Pinned Bottom Action Dock */}
            <div class="setup-dock-footer">
              <div class="setup-actions">
                <button
                  type="button"
                  class="btn btn--neutral btn--lg setup-btn-cancel"
                  onClick={() => setActiveScreen("create-choose")}
                  disabled={creating()}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn btn--primary btn--lg create-submit-btn"
                  onClick={handleCreate}
                  disabled={!canCreate()}
                >
                  <IconPlus />
                  <span>{creating() ? "Creating..." : "Create Instance"}</span>
                </button>
              </div>

              <p class="setup-hint">
                <Show
                  when={loader() === "vanilla" || !!loaderVersion() || isLoaderLoading()}
                  fallback={
                    <span class="setup-hint--warn">
                      {loaderLabel(loader())} has no builds for Minecraft {selectedGameVersion()}.
                    </span>
                  }
                >
                  Downloads in the background and registers in Library immediately.
                </Show>
              </p>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
};

export default CreateCustom;
