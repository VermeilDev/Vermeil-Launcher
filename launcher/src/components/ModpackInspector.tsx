// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  ContentVersion,
  ModHit,
  getCfModFiles,
  getModVersions,
  getProjectDetails,
} from "../ipc/commands";
import { formatDate, formatDownloads, formatSize, formatVersionRange } from "../lib/format";
import { isFavorite, toggleFavoriteItem } from "../services/favorites";
import {
  IconAlertTriangle,
  IconArrowRight,
  IconCheck,
  IconCurseForge,
  IconExternalLink,
  IconHeart,
  IconLayers,
  IconModrinth,
  IconPlus,
  IconReload,
  IconSearch,
} from "./Icons";

export interface ModpackInspectorProps {
  pack: ModHit | null;
  source: "modrinth" | "curseforge" | "favorites";
  installedInstances: Array<{ id: string; name: string }>;
  busy?: boolean;
  onInstall: (pack: ModHit, versionId?: string) => void;
  onOpenInstance?: (instanceId: string) => void;
}

const LOADER_ORDER = ["fabric", "quilt", "neoforge", "forge"];
function extractLoaders(hit: ModHit): string[] {
  const cats = hit.categories ?? [];
  return LOADER_ORDER.filter((l) => cats.includes(l));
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

function externalModpackUrl(source: "modrinth" | "curseforge", pack: ModHit): string {
  if (source === "curseforge") {
    return `https://www.curseforge.com/minecraft/modpacks/${pack.slug || pack.project_id}`;
  }
  return `https://modrinth.com/modpack/${pack.slug || pack.project_id}`;
}

const CACHE_LIMIT = 50;
const versionCache = new Map<string, ContentVersion[]>();
const detailsCache = new Map<
  string,
  { downloads?: number; follows?: number; date_modified?: string | null; description?: string | null }
>();

function setVersionCache(key: string, val: ContentVersion[]) {
  versionCache.set(key, val);
  while (versionCache.size > CACHE_LIMIT) {
    const oldest = versionCache.keys().next();
    if (oldest.done) break;
    versionCache.delete(oldest.value);
  }
}

const ModpackInspector: Component<ModpackInspectorProps> = (props) => {
  const [inspTab, setInspTab] = createSignal<"overview" | "versions">("overview");
  const [versions, setVersions] = createSignal<ContentVersion[]>([]);
  const [loadingVersions, setLoadingVersions] = createSignal(false);
  const [versionError, setVersionError] = createSignal<string | null>(null);
  const [versionSearch, setVersionSearch] = createSignal("");
  const [channelFilter, setChannelFilter] = createSignal<"all" | "release" | "beta" | "alpha">("all");
  const [selectedVersionId, setSelectedVersionId] = createSignal<string | null>(null);

  const [liveDownloads, setLiveDownloads] = createSignal<number | null>(null);
  const [liveFollows, setLiveFollows] = createSignal<number | null>(null);
  const [liveDateModified, setLiveDateModified] = createSignal<string | null>(null);
  const [liveDescription, setLiveDescription] = createSignal<string | null>(null);

  const effectiveSource = createMemo<"modrinth" | "curseforge">(() => {
    const p = props.pack as any;
    if (p?.platform === "curseforge" || p?.platform === "modrinth") return p.platform;
    if (props.source === "curseforge") return "curseforge";
    if (p?.project_id && /^\d+$/.test(p.project_id)) return "curseforge";
    return "modrinth";
  });

  let fetchSeq = 0;
  let lastProjectId: string | null = null;

  createEffect(() => {
    const p = props.pack;
    const seq = ++fetchSeq;

    if (!p) {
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

    if (lastProjectId !== p.project_id) {
      lastProjectId = p.project_id;
      setInspTab("overview");
      setVersionSearch("");
      setChannelFilter("all");
    }

    const src = effectiveSource();
    const detailKey = `${src}:${p.project_id}`;
    const cachedDetails = detailsCache.get(detailKey);

    setLiveDownloads(cachedDetails?.downloads ?? p.downloads ?? 0);
    setLiveFollows(cachedDetails?.follows ?? p.follows ?? 0);
    setLiveDateModified(cachedDetails?.date_modified ?? p.date_modified ?? null);
    setLiveDescription(cachedDetails?.description || p.description || "");

    // Enrich metrics when viewing saved Favorites (where downloads/follows start at 0)
    if (!cachedDetails && (!p.downloads || !p.description)) {
      getProjectDetails(src, p.project_id)
        .then((details) => {
          if (seq !== fetchSeq) return;
          detailsCache.set(detailKey, details);
          if (details.downloads !== undefined) setLiveDownloads(details.downloads);
          if (details.follows !== undefined) setLiveFollows(details.follows);
          if (details.date_modified) setLiveDateModified(details.date_modified);
          if (details.description && !p.description) setLiveDescription(details.description);
        })
        .catch(() => {
          // Best-effort enrichment
        });
    }

    const cacheKey = `${src}:${p.project_id}`;
    const cached = versionCache.get(cacheKey);
    if (cached) {
      setVersions(cached);
      setLoadingVersions(false);
      setVersionError(null);
      const rec = cached.find((v) => v.recommended) || cached[0];
      setSelectedVersionId(rec ? rec.id : null);
      return;
    }

    setVersions([]);
    setSelectedVersionId(null);
    setLoadingVersions(true);
    setVersionError(null);

    const req =
      src === "curseforge"
        ? getCfModFiles(p.project_id, "", "")
        : getModVersions(p.project_id, "", "", "modpack");

    req
      .then((res) => {
        if (seq !== fetchSeq) return;
        setVersionCache(cacheKey, res);
        setVersions(res);
        const rec = res.find((v) => v.recommended) || res[0];
        setSelectedVersionId(rec ? rec.id : null);
      })
      .catch((err) => {
        if (seq !== fetchSeq) return;
        setVersionError(typeof err === "string" ? err : "Could not load modpack versions.");
      })
      .finally(() => {
        if (seq === fetchSeq) setLoadingVersions(false);
      });
  });

  const filteredVersions = createMemo(() => {
    let list = versions();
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

  return (
    <aside class="mod-inspector" aria-label="Modpack inspector">
      <Show
        when={props.pack}
        fallback={
          <div class="mod-inspector-empty">
            <div class="mod-inspector-empty-ico"><IconLayers /></div>
            <div class="mod-inspector-empty-title">Modpack Inspector</div>
            <div class="mod-inspector-empty-desc">
              Select any modpack from the ledger to inspect supported loaders, game versions, and choose a specific release.
            </div>
          </div>
        }
      >
        {(pack) => {
          const src = () => effectiveSource();
          const fav = () => isFavorite(src(), pack().project_id);
          const loaders = () => extractLoaders(pack());
          const installedCount = () => props.installedInstances.length;

          return (
            <>
              {/* Pinned Header */}
              <div class="mod-insp-header">
                <div class="mod-insp-ico">
                  <Show when={pack().icon_url} fallback={<IconLayers />}>
                    <img src={pack().icon_url!} alt="" draggable={false} />
                  </Show>
                </div>
                <div class="mod-insp-titles">
                  <div class="mod-insp-title">{pack().title}</div>
                  <div class="mod-insp-sub">
                    <Show when={pack().author}>
                      <span class="mod-insp-author">by {pack().author}</span>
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
                      const p = pack();
                      toggleFavoriteItem({
                        id: `${src()}:${p.project_id}`,
                        platform: src(),
                        project_id: p.project_id,
                        slug: p.slug,
                        title: p.title,
                        description: liveDescription() || p.description,
                        author: p.author || undefined,
                        icon_url: p.icon_url || undefined,
                        category: "modpack",
                        loaders: loaders(),
                        versions: p.versions || [],
                        version_name: p.version_name || undefined,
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
                    onClick={() => openUrl(externalModpackUrl(src(), pack()))}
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
                    <span class="mod-insp-tab-badge">{versions().length}</span>
                  </Show>
                </button>
              </div>

              {/* ── TAB 1: OVERVIEW ── */}
              <Show when={inspTab() === "overview"}>
                <div class="mod-insp-scroll">
                  <Show when={liveDescription() || pack().description}>
                    <p class="mod-insp-desc">{liveDescription() || pack().description}</p>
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
                    <div class="mod-insp-kv">
                      <span>Loaders</span>
                      <span>
                        {loaders().length > 0
                          ? loaders().map((l) => l.charAt(0).toUpperCase() + l.slice(1)).join(" · ")
                          : "Universal"}
                      </span>
                    </div>
                    <div class="mod-insp-kv">
                      <span>Minecraft</span>
                      <span>{formatVersionRange(pack().versions) || "Any"}</span>
                    </div>
                    <Show when={selectedVersionObj() || pack().version_name}>
                      <div class="mod-insp-kv">
                        <span>Selected build</span>
                        <span class="mod-insp-kv-truncate">
                          {selectedVersionObj()?.name || pack().version_name}
                        </span>
                      </div>
                    </Show>
                  </div>

                  {/* Installed Instances Notice */}
                  <Show when={installedCount() > 0}>
                    <div class="mod-insp-installed-box">
                      <div class="mod-insp-installed-head">
                        <IconCheck />
                        <span>Installed in {installedCount()} {installedCount() === 1 ? "instance" : "instances"}</span>
                      </div>
                      <div class="mod-insp-installed-list">
                        <For each={props.installedInstances}>
                          {(inst) => (
                            <button
                              type="button"
                              class="mod-insp-installed-chip"
                              onClick={() => props.onOpenInstance?.(inst.id)}
                            >
                              <span>{inst.name}</span>
                              <IconArrowRight />
                            </button>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>

                  <button
                    type="button"
                    class="mod-insp-jump-btn"
                    onClick={() => setInspTab("versions")}
                  >
                    <span>
                      {loadingVersions()
                        ? "Loading releases..."
                        : `Browse ${versions().length} available ${versions().length === 1 ? "release" : "releases"}`}
                    </span>
                    <IconArrowRight />
                  </button>
                </div>
              </Show>

              {/* ── TAB 2: VERSIONS ── */}
              <Show when={inspTab() === "versions"}>
                <div class="mod-insp-versions-pane">
                  <div class="mod-insp-ver-controls">
                    <div class="mod-insp-ver-search">
                      <IconSearch />
                      <input
                        type="text"
                        placeholder="Filter releases or MC version..."
                        value={versionSearch()}
                        onInput={(e) => setVersionSearch(e.currentTarget.value)}
                      />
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
                    <div class="mod-insp-ver-state">Loading releases...</div>
                  </Show>
                  <Show when={versionError()}>
                    <div class="mod-insp-ver-state mod-insp-ver-state--err">
                      <IconAlertTriangle /> {versionError()}
                    </div>
                  </Show>
                  <Show when={!loadingVersions() && !versionError() && filteredVersions().length === 0}>
                    <div class="mod-insp-ver-state">No matching releases found.</div>
                  </Show>
                  <Show when={!loadingVersions() && !versionError() && filteredVersions().length > 0}>
                    <div class="mod-insp-ver-list mod-insp-ver-list--scroll">
                      <For each={filteredVersions().slice(0, 60)}>
                        {(v) => {
                          const isSel = () => selectedVersionId() === v.id;
                          return (
                            <button
                              type="button"
                              class={`mod-insp-ver-row ${isSel() ? "selected" : ""}`}
                              onClick={() => setSelectedVersionId(v.id)}
                            >
                              <div class="mod-insp-ver-row-top">
                                <span class="mod-insp-ver-name">{v.name}</span>
                                <span class={`mod-insp-ch-tag ch-${v.channel.toLowerCase()}`}>
                                  {channelLabel(v.channel)}
                                </span>
                              </div>
                              <div class="mod-insp-ver-row-meta">
                                <span>
                                  {v.game_versions.length > 0 ? formatVersionRange(v.game_versions) : "Any"}
                                  {v.loaders.length > 0 ? ` · ${v.loaders.join(", ")}` : ""}
                                </span>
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
                <button
                  type="button"
                  class="btn btn--primary"
                  style="width:100%"
                  disabled={props.busy}
                  onClick={() => props.onInstall(pack(), selectedVersionId() ?? undefined)}
                >
                  <Show when={!props.busy} fallback={<span class="spin-icon"><IconReload /></span>}>
                    <IconPlus />
                  </Show>
                  <span>
                    {props.busy
                      ? "Queued..."
                      : installedCount() > 0
                      ? "Install Another Instance"
                      : selectedVersionObj()
                      ? `Install ${selectedVersionObj()!.name}`
                      : "Install Modpack"}
                  </span>
                </button>
              </div>
            </>
          );
        }}
      </Show>
    </aside>
  );
};

export default ModpackInspector;
