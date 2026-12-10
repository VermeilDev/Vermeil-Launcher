// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  CompanionBuild,
  ContentVersion,
  ModHit,
  ModUpdate,
  getCfModFiles,
  getInstanceCompanionBuilds,
  getModVersions,
  getProjectDetails,
  reinstallInstanceCompanion,
  setInstanceCompanionEnabled,
} from "../ipc/commands";
import { formatDate, formatDownloads, formatSize, formatVersionRange } from "../lib/format";
import { resolveAssetUrl } from "../lib/assets";
import { showToast } from "../App";
import { isFavorite, toggleFavoriteItem } from "../services/favorites";
import TactileSwitch from "./TactileSwitch";
import {
  IconAlertTriangle,
  IconArrowRight,
  IconArrowUp,
  IconBolt,
  IconCheck,
  IconCube,
  IconCurseForge,
  IconDownload,
  IconExternalLink,
  IconHeart,
  IconModrinth,
  IconPlus,
  IconRefresh,
  IconReload,
  IconSearch,
  IconShirt,
  IconTrash,
  IconWand,
} from "./Icons";

export type InspectedContent =
  | { kind: "companion" }
  | {
      kind: "local";
      installedMod: any;
      category: string;
    }
  | {
      kind: "mod";
      mod: ModHit;
      source: "modrinth" | "curseforge";
      category: string;
      loaders: string[];
      installedMod?: any;
      compatible?: boolean;
      incompatibleReason?: string;
      update?: ModUpdate;
    };

export interface ModInspectorProps {
  item: InspectedContent | null;
  instanceId: string;
  loader: string;
  gameVersion: string;
  companionVersion?: string | null;
  companionEnabled?: boolean;
  busy?: boolean;
  /** Increment to force-open the Versions tab (e.g. from Compatibility Notice). */
  openVersionsTrigger?: number;
  onInstall: (mod: ModHit, version?: ContentVersion) => void;
  onToggleInstalled?: (mod: any) => Promise<void> | void;
  onRemoveInstalled?: (mod: any) => Promise<void> | void;
  onUpdateInstalled?: (projectId: string, title: string) => void;
  onConvertInstalled?: (mod: any) => void;
  onCompanionChanged?: () => Promise<void> | void;
}

const CACHE_LIMIT = 60;
const versionCache = new Map<string, ContentVersion[]>();
const detailsCache = new Map<string, { downloads?: number; follows?: number; date_modified?: string | null; description?: string | null }>();

function setVersionCache(key: string, val: ContentVersion[]) {
  versionCache.set(key, val);
  while (versionCache.size > CACHE_LIMIT) {
    const oldest = versionCache.keys().next();
    if (oldest.done) break;
    versionCache.delete(oldest.value);
  }
}

function channelLabel(channel: string): string {
  switch (channel.toLowerCase()) {
    case "release":
      return "Release";
    case "beta":
      return "Beta";
    case "alpha":
      return "Alpha";
    default:
      return channel || "Release";
  }
}

function externalProjectUrl(source: "modrinth" | "curseforge", mod: ModHit, category: string): string {
  if (source === "curseforge") {
    const section =
      category === "resourcepack"
        ? "texture-packs"
        : category === "shader"
        ? "shaders"
        : "mc-mods";
    return `https://www.curseforge.com/minecraft/${section}/${mod.slug || mod.project_id}`;
  }
  const typePath =
    category === "resourcepack"
      ? "resourcepack"
      : category === "shader"
      ? "shader"
      : category === "datapack"
      ? "datapack"
      : "mod";
  return `https://modrinth.com/${typePath}/${mod.slug || mod.project_id}`;
}

const ModInspector: Component<ModInspectorProps> = (props) => {
  // Active tab inside inspector: Overview vs Versions
  const [inspTab, setInspTab] = createSignal<"overview" | "versions">("overview");

  // Online mod state
  const [versions, setVersions] = createSignal<ContentVersion[]>([]);
  const [loadingVersions, setLoadingVersions] = createSignal(false);
  const [versionError, setVersionError] = createSignal<string | null>(null);
  const [versionSearch, setVersionSearch] = createSignal("");
  const [channelFilter, setChannelFilter] = createSignal<"all" | "release" | "beta" | "alpha">("all");
  const [showAllVersions, setShowAllVersions] = createSignal(false);
  const [selectedVersionId, setSelectedVersionId] = createSignal<string | null>(null);

  const [liveDownloads, setLiveDownloads] = createSignal<number | null>(null);
  const [liveFollows, setLiveFollows] = createSignal<number | null>(null);
  const [liveDateModified, setLiveDateModified] = createSignal<string | null>(null);
  const [liveDescription, setLiveDescription] = createSignal<string | null>(null);

  // Companion mod state
  const [companionBuilds, setCompanionBuilds] = createSignal<CompanionBuild[]>([]);
  const [companionLoading, setCompanionLoading] = createSignal(false);
  const [companionError, setCompanionError] = createSignal<string | null>(null);
  const [selectedCompanionFile, setSelectedCompanionFile] = createSignal<string | null>(null);
  const [companionBusy, setCompanionBusy] = createSignal(false);

  const modItem = createMemo(() => (props.item?.kind === "mod" ? props.item : null));
  const localItem = createMemo(() => (props.item?.kind === "local" ? props.item : null));
  const isCompanion = createMemo(() => props.item?.kind === "companion");

  // External trigger to jump straight to Versions tab
  createEffect(() => {
    const trig = props.openVersionsTrigger;
    if (trig && trig > 0) {
      setInspTab("versions");
      setShowAllVersions(true);
    }
  });

  const effectiveSource = createMemo<"modrinth" | "curseforge">(() => {
    const it = modItem();
    if (!it) return "modrinth";
    return it.source === "curseforge" || /^\d+$/.test(it.mod.project_id || "")
      ? "curseforge"
      : "modrinth";
  });

  let modFetchSeq = 0;
  let lastProjectId: string | null = null;

  // Hydrate project details & versions whenever inspected mod changes
  createEffect(() => {
    const it = modItem();
    const loader = props.loader;
    const gameVersion = props.gameVersion;
    const seq = ++modFetchSeq;

    if (!it) {
      lastProjectId = null;
      setVersions([]);
      setSelectedVersionId(null);
      setVersionError(null);
      setLoadingVersions(false);
      setLiveDownloads(null);
      setLiveFollows(null);
      setLiveDateModified(null);
      setLiveDescription(null);
      return;
    }

    const m = it.mod;
    if (lastProjectId !== m.project_id) {
      lastProjectId = m.project_id;
      setInspTab("overview");
      setVersionSearch("");
      setChannelFilter("all");
      setShowAllVersions(false);
    }

    const src = effectiveSource();
    const detailKey = `${src}:${m.project_id}`;
    const cachedDetails = detailsCache.get(detailKey);

    setLiveDownloads(cachedDetails?.downloads ?? m.downloads ?? 0);
    setLiveFollows(cachedDetails?.follows ?? m.follows ?? 0);
    setLiveDateModified(cachedDetails?.date_modified ?? m.date_modified ?? null);
    setLiveDescription(cachedDetails?.description || m.description || "");

    if (!cachedDetails && (!m.downloads || !m.description)) {
      getProjectDetails(src, m.project_id)
        .then((details) => {
          if (seq !== modFetchSeq) return;
          detailsCache.set(detailKey, details);
          if (details.downloads !== undefined) setLiveDownloads(details.downloads);
          if (details.follows !== undefined) setLiveFollows(details.follows);
          if (details.date_modified) setLiveDateModified(details.date_modified);
          if (details.description && !m.description) setLiveDescription(details.description);
        })
        .catch(() => {
          // Best-effort enrichment only
        });
    }

    const installedVersionId = it.installedMod?.version_id as string | undefined;
    const initSelection = (list: ContentVersion[]) => {
      if (installedVersionId) {
        const current = list.find((v) => v.id === installedVersionId);
        if (current) {
          setSelectedVersionId(current.id);
          return;
        }
      }
      const best =
        list.find((v) => v.recommended && v.compatible) ||
        list.find((v) => v.recommended) ||
        list.find((v) => v.compatible) ||
        list[0];
      setSelectedVersionId(best ? best.id : null);
    };

    const cacheKey = `${src}:${m.project_id}:${loader}:${gameVersion}:${it.category}`;
    const cached = versionCache.get(cacheKey);
    if (cached) {
      setVersions(cached);
      setLoadingVersions(false);
      setVersionError(null);
      initSelection(cached);
      return;
    }

    setVersions([]);
    setSelectedVersionId(null);
    setLoadingVersions(true);
    setVersionError(null);

    const req =
      src === "curseforge"
        ? getCfModFiles(m.project_id, loader, gameVersion)
        : getModVersions(m.project_id, loader, gameVersion, it.category);

    req
      .then((res) => {
        if (seq !== modFetchSeq) return;
        setVersionCache(cacheKey, res);
        setVersions(res);
        initSelection(res);
      })
      .catch((err) => {
        if (seq !== modFetchSeq) return;
        setVersionError(typeof err === "string" ? err : "Could not load versions.");
      })
      .finally(() => {
        if (seq === modFetchSeq) setLoadingVersions(false);
      });
  });

  // Load companion builds when companion mod is inspected
  let compFetchSeq = 0;
  createEffect(() => {
    const comp = isCompanion();
    const instId = props.instanceId;
    const seq = ++compFetchSeq;
    if (!comp || !instId) {
      setCompanionBuilds([]);
      setSelectedCompanionFile(null);
      setCompanionError(null);
      setCompanionLoading(false);
      return;
    }
    setInspTab("overview");
    setCompanionLoading(true);
    setCompanionError(null);
    getInstanceCompanionBuilds(instId)
      .then((res) => {
        if (seq !== compFetchSeq) return;
        setCompanionBuilds(res);
        const active = res.find((b) => b.is_active) || res[0];
        setSelectedCompanionFile(active ? active.file : null);
      })
      .catch((err) => {
        if (seq !== compFetchSeq) return;
        setCompanionError(typeof err === "string" ? err : "Could not load companion builds.");
      })
      .finally(() => {
        if (seq === compFetchSeq) setCompanionLoading(false);
      });
  });

  const compatibleCount = createMemo(() => versions().filter((v) => v.compatible).length);
  const incompatibleCount = createMemo(() => versions().filter((v) => !v.compatible).length);

  const filteredVersions = createMemo(() => {
    let list = versions();
    if (!showAllVersions()) {
      const hasCompat = list.some((v) => v.compatible);
      if (hasCompat) list = list.filter((v) => v.compatible);
    }
    const ch = channelFilter();
    if (ch !== "all") {
      list = list.filter((v) => v.channel.toLowerCase() === ch);
    }
    const q = versionSearch().trim().toLowerCase();
    if (q) {
      list = list.filter(
        (v) =>
          v.name.toLowerCase().includes(q) ||
          (v.filename && v.filename.toLowerCase().includes(q)) ||
          v.game_versions.some((gv) => gv.toLowerCase().includes(q)) ||
          v.loaders.some((l) => l.toLowerCase().includes(q))
      );
    }
    return list;
  });

  const selectedVersionObj = createMemo(() => versions().find((v) => v.id === selectedVersionId()));
  const installedVersionId = createMemo(() => modItem()?.installedMod?.version_id as string | undefined);
  const isSelectedInstalled = createMemo(
    () => Boolean(installedVersionId() && installedVersionId() === selectedVersionId())
  );

  const environmentText = createMemo(() => {
    const m = modItem()?.mod;
    if (!m) return "";
    const parts: string[] = [];
    if (m.client_side === "required" || m.client_side === "optional") parts.push(`Client ${m.client_side}`);
    if (m.server_side === "required" || m.server_side === "optional") parts.push(`Server ${m.server_side}`);
    return parts.join(" · ");
  });

  const selectedCompBuild = createMemo(() =>
    companionBuilds().find((b) => b.file === selectedCompanionFile())
  );

  const handleCompanionToggle = async (next: boolean) => {
    if (companionBusy() || !props.instanceId) return;
    setCompanionBusy(true);
    try {
      await setInstanceCompanionEnabled(props.instanceId, next);
      await props.onCompanionChanged?.();
      showToast({
        title: next ? "Companion enabled" : "Companion disabled",
        message: next
          ? "Vermeil features will run on next game launch."
          : "Vermeil features disabled for this instance.",
        type: "success",
      });
    } catch (e) {
      showToast({ title: "Update failed", message: String(e), type: "error" });
    } finally {
      setCompanionBusy(false);
    }
  };

  const handleCompanionInstall = async () => {
    const file = selectedCompanionFile();
    if (!file || companionBusy() || !props.instanceId) return;
    setCompanionBusy(true);
    try {
      const wasActive = Boolean(selectedCompBuild()?.is_active);
      const installedVer = await reinstallInstanceCompanion(props.instanceId, file);
      await props.onCompanionChanged?.();
      const refreshed = await getInstanceCompanionBuilds(props.instanceId);
      setCompanionBuilds(refreshed);
      showToast({
        title: wasActive ? "Companion reinstalled" : "Companion updated",
        message: `Installed Vermeil Companion v${installedVer}.`,
        type: "success",
      });
    } catch (e) {
      showToast({ title: "Install failed", message: String(e), type: "error" });
    } finally {
      setCompanionBusy(false);
    }
  };

  return (
    <aside class="mod-inspector" aria-label="Content inspector">
      <Show
        when={props.item}
        fallback={
          <div class="mod-inspector-empty">
            <div class="mod-inspector-empty-ico"><IconCube /></div>
            <div class="mod-inspector-empty-title">Inspector</div>
            <div class="mod-inspector-empty-desc">
              Select any mod, resource pack, shader, or datapack from the ledger to view details and switch versions.
            </div>
          </div>
        }
      >
        {/* ═══ COMPANION MOD INSPECTOR ═══ */}
        <Show when={isCompanion()}>
          <div class="mod-insp-header">
            <div class="mod-insp-ico mod-insp-ico--companion">
              <img src="/logo.png" alt="" draggable={false} />
            </div>
            <div class="mod-insp-titles">
              <div class="mod-insp-title">Vermeil Companion Mod</div>
              <div class="mod-insp-sub">
                <span>by Vermeil</span>
                <span class="mod-insp-pill mod-insp-pill--accent"><IconBolt /> Managed</span>
              </div>
            </div>
          </div>

          <div class="mod-insp-tabs">
            <button
              type="button"
              class={`mod-insp-tab ${inspTab() === "overview" ? "active" : ""}`}
              onClick={() => setInspTab("overview")}
            >
              Overview
            </button>
            <button
              type="button"
              class={`mod-insp-tab ${inspTab() === "versions" ? "active" : ""}`}
              onClick={() => setInspTab("versions")}
            >
              <span>Builds</span>
              <Show when={companionBuilds().length > 0}>
                <span class="mod-insp-tab-badge">{companionBuilds().length}</span>
              </Show>
            </button>
          </div>

          <Show
            when={inspTab() === "overview"}
            fallback={
              <div class="mod-insp-versions-pane">
                <Show when={companionLoading()}>
                  <div class="mod-insp-ver-state">Loading builds...</div>
                </Show>
                <Show when={companionError()}>
                  <div class="mod-insp-ver-state mod-insp-ver-state--err">{companionError()}</div>
                </Show>
                <Show when={!companionLoading() && !companionError()}>
                  <div class="mod-insp-ver-list mod-insp-ver-list--scroll">
                    <For each={companionBuilds()}>
                      {(b) => (
                        <button
                          type="button"
                          class={`mod-insp-ver-row ${selectedCompanionFile() === b.file ? "selected" : ""}`}
                          onClick={() => setSelectedCompanionFile(b.file)}
                        >
                          <div class="mod-insp-ver-row-top">
                            <span class="mod-insp-ver-name">v{b.version}</span>
                            <Show when={b.is_active}>
                              <span class="inst-status-pill inst-status-pill--installed"><IconCheck /> Active</span>
                            </Show>
                          </div>
                          <div class="mod-insp-ver-row-meta">
                            <span>{b.file}</span>
                            <span>{formatSize(b.size)}</span>
                          </div>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            }
          >
            <div class="mod-insp-scroll">
              <p class="mod-insp-desc">
                Adds Vermeil's custom 3D menus, Obsidian Settings workbench, QoL tools (zoom, fullbright, minimal HUD), custom capes, and live launcher theme sync without third-party dependencies. Auto-installed and managed by Vermeil.
              </p>

              <div class="mod-insp-specs">
                <div class="mod-insp-kv">
                  <span>Active build</span>
                  <span>{props.companionVersion || "Managed"}</span>
                </div>
                <div class="mod-insp-kv">
                  <span>Target</span>
                  <span>{props.loader} · {props.gameVersion}</span>
                </div>
                <div class="mod-insp-kv">
                  <span>Enabled</span>
                  <TactileSwitch
                    class="tactile-switch--sm"
                    checked={props.companionEnabled ?? true}
                    disabled={companionBusy()}
                    aria-label="Toggle companion mod"
                    onChange={handleCompanionToggle}
                  />
                </div>
              </div>

              <button
                type="button"
                class="mod-insp-jump-btn"
                onClick={() => setInspTab("versions")}
              >
                <span>Browse available companion builds ({companionBuilds().length})</span>
                <IconArrowRight />
              </button>
            </div>
          </Show>

          <div class="mod-insp-footer">
            <button
              type="button"
              class="btn btn--primary"
              style="width:100%"
              disabled={companionBusy() || !selectedCompanionFile()}
              onClick={handleCompanionInstall}
            >
              <Show when={companionBusy()} fallback={selectedCompBuild()?.is_active ? <IconRefresh /> : <IconDownload />}>
                <span class="spin-icon"><IconReload /></span>
              </Show>
              <span>
                {companionBusy()
                  ? "Installing..."
                  : selectedCompBuild()?.is_active
                  ? "Reinstall Build"
                  : "Switch Build"}
              </span>
            </button>
          </div>
        </Show>

        {/* ═══ LOCAL UNTRACKED FILE INSPECTOR ═══ */}
        <Show when={localItem()}>
          {(loc) => (
            <>
              <div class="mod-insp-header">
                <div class="mod-insp-ico">
                  <Show when={resolveAssetUrl(loc().installedMod?.local_icon_path)} fallback={
                    loc().category === "resourcepack" ? <IconShirt /> : loc().category === "shader" ? <IconWand /> : <IconCube />
                  }>
                    {(url) => <img src={url()} alt="" draggable={false} />}
                  </Show>
                </div>
                <div class="mod-insp-titles">
                  <div class="mod-insp-title">{loc().installedMod.title || loc().installedMod.filename}</div>
                  <div class="mod-insp-sub">
                    <span class="mod-insp-pill">Local file</span>
                  </div>
                </div>
              </div>

              <div class="mod-insp-scroll">
                <p class="mod-insp-desc">
                  {loc().installedMod.description || "Added directly to this instance folder without a linked Modrinth or CurseForge project."}
                </p>

                <div class="mod-insp-specs">
                  <div class="mod-insp-kv">
                    <span>Filename</span>
                    <span class="mod-insp-kv-truncate">{loc().installedMod.filename}</span>
                  </div>
                  <div class="mod-insp-kv">
                    <span>Category</span>
                    <span>{loc().category}</span>
                  </div>
                  <div class="mod-insp-kv">
                    <span>Status</span>
                    <span>{loc().installedMod.enabled ? "Enabled" : "Disabled"}</span>
                  </div>
                </div>
              </div>

              <div class="mod-insp-footer">
                <div class="mod-insp-cta-row">
                  <button
                    type="button"
                    class="btn"
                    style="flex:1"
                    onClick={() => props.onToggleInstalled?.(loc().installedMod)}
                  >
                    {loc().installedMod.enabled ? "Disable" : "Enable"}
                  </button>
                  <button
                    type="button"
                    class="btn btn--danger btn--icon tip-left"
                    data-tip="Remove file"
                    aria-label="Remove file"
                    onClick={() => props.onRemoveInstalled?.(loc().installedMod)}
                  >
                    <IconTrash />
                  </button>
                </div>
              </div>
            </>
          )}
        </Show>

        {/* ═══ ONLINE / INSTALLED PROJECT INSPECTOR (TABBED: OVERVIEW | VERSIONS) ═══ */}
        <Show when={modItem()}>
          {(it) => {
            const m = () => it().mod;
            const src = () => effectiveSource();
            const fav = () => isFavorite(src(), m().project_id);
            const installed = () => Boolean(it().installedMod);
            const iconSrc = () =>
              resolveAssetUrl(it().installedMod?.local_icon_path) || m().icon_url || undefined;

            return (
              <>
                <div class="mod-insp-header">
                  <div class="mod-insp-ico">
                    <Show when={iconSrc()} fallback={<IconBolt />}>
                      {(u) => <img src={u()} alt="" draggable={false} />}
                    </Show>
                  </div>
                  <div class="mod-insp-titles">
                    <div class="mod-insp-title">{m().title}</div>
                    <div class="mod-insp-sub">
                      <Show when={m().author}>
                        <span class="mod-insp-author">by {m().author}</span>
                      </Show>
                      <span class={`mod-insp-pill ${src() === "modrinth" ? "mod-insp-pill--mr" : "mod-insp-pill--cf"}`}>
                        <Show when={src() === "modrinth"} fallback={<><IconCurseForge /> CF</>}>
                          <><IconModrinth /> MR</>
                        </Show>
                      </span>
                    </div>
                  </div>
                  <div class="mod-insp-head-acts">
                    <button
                      type="button"
                      class={`card-fav-ghost tip-below ${fav() ? "active" : ""}`}
                      data-tip={fav() ? "Unfavorite" : "Favorite"}
                      aria-label="Toggle favorite"
                      onClick={() => {
                        const mod = m();
                        toggleFavoriteItem({
                          id: `${src()}:${mod.project_id}`,
                          platform: src(),
                          project_id: mod.project_id,
                          slug: mod.slug,
                          title: mod.title,
                          description: liveDescription() || mod.description,
                          author: mod.author || undefined,
                          icon_url: mod.icon_url || undefined,
                          category: (it().category || mod.project_type || "mod") as any,
                          loaders: it().loaders || mod.categories || [],
                          versions: mod.versions || [],
                          version_name: mod.version_name || undefined,
                          date_added: new Date().toISOString(),
                        });
                      }}
                    >
                      <IconHeart filled={fav()} />
                    </button>
                    <button
                      type="button"
                      class="card-fav-ghost tip-below tip-right"
                      data-tip={src() === "modrinth" ? "Open on Modrinth" : "Open on CurseForge"}
                      aria-label="Open project page"
                      onClick={() => openUrl(externalProjectUrl(src(), m(), it().category))}
                    >
                      <IconExternalLink />
                    </button>
                  </div>
                </div>

                {/* Tab Strip: Overview | Versions */}
                <div class="mod-insp-tabs">
                  <button
                    type="button"
                    class={`mod-insp-tab ${inspTab() === "overview" ? "active" : ""}`}
                    onClick={() => setInspTab("overview")}
                  >
                    Overview
                  </button>
                  <button
                    type="button"
                    class={`mod-insp-tab ${inspTab() === "versions" ? "active" : ""}`}
                    onClick={() => setInspTab("versions")}
                  >
                    <span>Versions</span>
                    <Show when={!loadingVersions() && versions().length > 0}>
                      <span class="mod-insp-tab-badge">
                        {compatibleCount() > 0 ? compatibleCount() : versions().length}
                      </span>
                    </Show>
                  </button>
                </div>

                {/* ── TAB 1: OVERVIEW (Description + Metrics + Specs never buried) ── */}
                <Show when={inspTab() === "overview"}>
                  <div class="mod-insp-scroll">
                    <Show when={liveDescription() || m().description}>
                      <p class="mod-insp-desc">{liveDescription() || m().description}</p>
                    </Show>

                    <div class="mod-insp-metrics">
                      <div class="mod-insp-metric">
                        <span class="mod-insp-metric-k">Downloads</span>
                        <span class="mod-insp-metric-v">
                          {liveDownloads() && liveDownloads()! > 0 ? formatDownloads(liveDownloads()!) : "—"}
                        </span>
                      </div>
                      <div class="mod-insp-metric">
                        <span class="mod-insp-metric-k">{src() === "curseforge" ? "Updated" : "Followers"}</span>
                        <span class="mod-insp-metric-v">
                          {src() === "curseforge"
                            ? (liveDateModified() ? formatDate(liveDateModified()!) : "—")
                            : (liveFollows() && liveFollows()! > 0 ? formatDownloads(liveFollows()!) : "—")}
                        </span>
                      </div>
                    </div>

                    <div class="mod-insp-specs">
                      <Show when={it().installedMod?.version_number}>
                        <div class="mod-insp-kv">
                          <span>Installed</span>
                          <span class="mod-insp-kv-truncate">{it().installedMod.version_number}</span>
                        </div>
                      </Show>
                      <Show when={it().update}>
                        <div class="mod-insp-kv">
                          <span>Update available</span>
                          <span style="color:var(--success)">{it().update!.latest_version_number}</span>
                        </div>
                      </Show>
                      <Show when={environmentText()}>
                        <div class="mod-insp-kv">
                          <span>Environment</span>
                          <span>{environmentText()}</span>
                        </div>
                      </Show>
                      <div class="mod-insp-kv">
                        <span>Target</span>
                        <span style={it().compatible === false ? "color:var(--danger)" : "color:var(--success)"}>
                          {it().compatible === false
                            ? (it().incompatibleReason || "Incompatible")
                            : `${props.loader} · ${props.gameVersion}`}
                        </span>
                      </div>
                      <Show when={selectedVersionObj()}>
                        {(sel) => (
                          <div class="mod-insp-kv">
                            <span>Selected build</span>
                            <span class="mod-insp-kv-truncate">{sel().name}</span>
                          </div>
                        )}
                      </Show>
                    </div>

                    <button
                      type="button"
                      class="mod-insp-jump-btn"
                      onClick={() => setInspTab("versions")}
                    >
                      <span>
                        {loadingVersions()
                          ? "Loading versions..."
                          : compatibleCount() > 0
                          ? `Browse ${compatibleCount()} compatible versions`
                          : `Browse all ${versions().length} versions`}
                      </span>
                      <IconArrowRight />
                    </button>
                  </div>
                </Show>

                {/* ── TAB 2: VERSIONS (Full-height dedicated version browser) ── */}
                <Show when={inspTab() === "versions"}>
                  <div class="mod-insp-versions-pane">
                    <div class="mod-insp-ver-controls">
                      <div class="mod-insp-ver-top-bar">
                        <div class="mod-insp-ver-search">
                          <IconSearch />
                          <input
                            type="text"
                            placeholder="Filter versions..."
                            value={versionSearch()}
                            onInput={(e) => setVersionSearch(e.currentTarget.value)}
                          />
                        </div>
                        <Show when={incompatibleCount() > 0}>
                          <button
                            type="button"
                            class={`mod-insp-show-all ${showAllVersions() ? "active" : ""}`}
                            onClick={() => setShowAllVersions(!showAllVersions())}
                          >
                            {showAllVersions() ? "Compat" : `+${incompatibleCount()} all`}
                          </button>
                        </Show>
                      </div>
                      <div class="mod-insp-channels">
                        <For each={["all", "release", "beta", "alpha"] as const}>
                          {(ch) => (
                            <button
                              type="button"
                              class={`mod-insp-ch-btn ${channelFilter() === ch ? "active" : ""}`}
                              onClick={() => setChannelFilter(ch)}
                            >
                              {ch === "all" ? "All" : ch.charAt(0).toUpperCase() + ch.slice(1)}
                            </button>
                          )}
                        </For>
                      </div>
                    </div>

                    <Show when={loadingVersions()}>
                      <div class="mod-insp-ver-state">Loading versions...</div>
                    </Show>
                    <Show when={versionError()}>
                      <div class="mod-insp-ver-state mod-insp-ver-state--err">
                        <IconAlertTriangle /> {versionError()}
                      </div>
                    </Show>
                    <Show when={!loadingVersions() && !versionError() && filteredVersions().length === 0}>
                      <div class="mod-insp-ver-state">No matching versions found.</div>
                    </Show>
                    <Show when={!loadingVersions() && !versionError() && filteredVersions().length > 0}>
                      <div class="mod-insp-ver-list mod-insp-ver-list--scroll">
                        <For each={filteredVersions().slice(0, 60)}>
                          {(v) => {
                            const isSel = () => selectedVersionId() === v.id;
                            const isInstVer = () => Boolean(installedVersionId() && installedVersionId() === v.id);
                            return (
                              <button
                                type="button"
                                class={`mod-insp-ver-row ${isSel() ? "selected" : ""} ${!v.compatible ? "incompatible" : ""}`}
                                onClick={() => setSelectedVersionId(v.id)}
                              >
                                <div class="mod-insp-ver-row-top">
                                  <span class="mod-insp-ver-name">{v.name}</span>
                                  <div class="mod-insp-ver-badges">
                                    <Show when={isInstVer()}>
                                      <span class="inst-status-pill inst-status-pill--installed"><IconCheck /> Installed</span>
                                    </Show>
                                    <span class={`mod-insp-ch-tag ch-${v.channel.toLowerCase()}`}>
                                      {channelLabel(v.channel)}
                                    </span>
                                  </div>
                                </div>
                                <div class="mod-insp-ver-row-meta">
                                  <span>{v.game_versions.length > 0 ? formatVersionRange(v.game_versions) : props.gameVersion}</span>
                                  <span>{v.size ? formatSize(v.size) : formatDate(v.date_published)}</span>
                                </div>
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    </Show>
                  </div>
                </Show>

                {/* Pinned Bottom Action Bar */}
                <div class="mod-insp-footer">
                  <Show
                    when={installed()}
                    fallback={
                      <button
                        type="button"
                        class="btn btn--primary"
                        style="width:100%"
                        disabled={props.busy || (!selectedVersionObj() && it().compatible === false)}
                        onClick={() => props.onInstall(m(), selectedVersionObj())}
                      >
                        <Show when={!props.busy} fallback={<span class="spin-icon"><IconReload /></span>}>
                          <IconPlus />
                        </Show>
                        <span>
                          {props.busy
                            ? "Installing..."
                            : selectedVersionObj()
                            ? `Install ${selectedVersionObj()!.name}`
                            : "Install"}
                        </span>
                      </button>
                    }
                  >
                    <div class="mod-insp-cta-row">
                      <Show when={it().compatible === false && m().project_id}>
                        <button
                          type="button"
                          class="btn btn--primary"
                          style="flex:1"
                          disabled={props.busy}
                          onClick={() => props.onConvertInstalled?.(it().installedMod)}
                        >
                          <IconRefresh />
                          <span>Convert to {props.loader}</span>
                        </button>
                      </Show>
                      <Show when={it().compatible !== false && selectedVersionObj() && !isSelectedInstalled()}>
                        <button
                          type="button"
                          class="btn btn--primary"
                          style="flex:1"
                          disabled={props.busy}
                          onClick={() => props.onInstall(m(), selectedVersionObj())}
                        >
                          <IconArrowUp />
                          <span>{props.busy ? "Installing..." : "Switch Version"}</span>
                        </button>
                      </Show>
                      <Show when={it().compatible !== false && (!selectedVersionObj() || isSelectedInstalled()) && it().update}>
                        <button
                          type="button"
                          class="btn btn--primary"
                          style="flex:1"
                          disabled={props.busy}
                          onClick={() => props.onUpdateInstalled?.(m().project_id, m().title)}
                        >
                          <IconArrowUp />
                          <span>Update</span>
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="btn"
                        style={
                          it().compatible !== false && (!selectedVersionObj() || isSelectedInstalled()) && !it().update
                            ? "flex:1"
                            : ""
                        }
                        disabled={!it().installedMod.enabled && it().compatible === false}
                        onClick={() => props.onToggleInstalled?.(it().installedMod)}
                      >
                        {it().installedMod.enabled ? "Disable" : "Enable"}
                      </button>
                      <button
                        type="button"
                        class="btn btn--danger btn--icon tip-left"
                        data-tip="Remove"
                        aria-label="Remove"
                        onClick={() => props.onRemoveInstalled?.(it().installedMod)}
                      >
                        <IconTrash />
                      </button>
                    </div>
                  </Show>
                </div>
              </>
            );
          }}
        </Show>
      </Show>
    </aside>
  );
};

export default ModInspector;
