// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createEffect, createResource, createMemo, onMount, onCleanup, For, Show } from "solid-js";
import {
  setActiveScreen,
  setActiveInstanceId,
  setInitialInstanceTab,
  instances,
  showToast,
  setDockPagination,
  setDockHidden,
} from "../App";
import { enqueueModpack, isModpackQueuedOrActive } from "../services/modpackQueue";
import {
  searchModpacks,
  searchCurseforge,
  installModpack,
  installCfModpack,
  getGameVersions,
  getSettings,
  ModHit,
} from "../ipc/commands";
import Dropdown, { DropdownOption } from "../components/Dropdown";
import ModpackInspector from "../components/ModpackInspector";
import {
  IconModrinth,
  IconCurseForge,
  IconLayers,
  IconHeart,
  IconArrowLeft,
  IconSearch,
  IconX,
  IconCheck,
  IconPlus,
} from "../components/Icons";
import { formatDownloads, formatVersionRange } from "../lib/format";
import { resolveAssetUrl } from "../lib/assets";
import { favoriteList, isFavorite, toggleFavoriteItem } from "../services/favorites";

const PAGE_SIZE = 12;

const LOADER_ORDER = ["fabric", "quilt", "neoforge", "forge"];
function extractLoaders(hit: ModHit): string[] {
  const cats = hit.categories ?? [];
  return LOADER_ORDER.filter((l) => cats.includes(l));
}

const SORT_OPTIONS = [
  { value: "relevance", label: "Relevance" },
  { value: "downloads", label: "Most Downloaded" },
  { value: "follows", label: "Most Followed" },
  { value: "newest", label: "Newest" },
  { value: "updated", label: "Recently Updated" },
];

const LOADER_OPTIONS = [
  { value: "", label: "All" },
  { value: "fabric", label: "Fabric" },
  { value: "neoforge", label: "NeoForge" },
  { value: "forge", label: "Forge" },
  { value: "quilt", label: "Quilt" },
];

const BrowseModpacks: Component = () => {
  const [query, setQuery] = createSignal("");
  const [results, setResults] = createSignal<ModHit[]>([]);
  const [searching, setSearching] = createSignal(false);
  const [confirmPack, setConfirmPack] = createSignal<{ pack: ModHit; versionId?: string } | null>(null);
  const [selectedPackId, setSelectedPackId] = createSignal<string | null>(null);
  const [page, setPage] = createSignal(1);
  const [totalHits, setTotalHits] = createSignal(0);
  const [sortBy, setSortBy] = createSignal("relevance");
  const [loaderFilter, setLoaderFilter] = createSignal("");
  const [versionFilter, setVersionFilter] = createSignal("");
  const [modSource, setModSource] = createSignal<"modrinth" | "curseforge" | "favorites">("modrinth");

  const favoriteModpacksCount = createMemo(
    () => favoriteList().filter((f) => f.category === "modpack").length
  );

  const [gameVersionsList] = createResource(async () => {
    try {
      const s = await getSettings();
      return await getGameVersions(s.show_snapshots);
    } catch {
      return [];
    }
  });

  const versionOptions = createMemo((): DropdownOption[] => {
    const list = gameVersionsList() || [];
    const opts: DropdownOption[] = [{ value: "", label: "All" }];
    for (const v of list) {
      opts.push({ value: v.id, label: v.id });
    }
    return opts;
  });

  let searchTimeout: number | undefined;
  let searchToken = 0;

  const totalPages = () => Math.max(1, Math.ceil(totalHits() / PAGE_SIZE));

  const handleSourceSelect = (source: "modrinth" | "curseforge" | "favorites") => {
    if (modSource() === source) return;
    setModSource(source);
    setSelectedPackId(null);
    setResults([]);
    setPage(1);
    doSearch(query(), 1);
  };

  const doSearch = async (q: string, p: number) => {
    const token = ++searchToken;
    setSearching(true);
    try {
      const source = modSource();

      if (source === "favorites") {
        const qLower = q.toLowerCase().trim();
        const lFilter = loaderFilter().toLowerCase();
        const vFilter = versionFilter();

        const allFavPacks = favoriteList().filter((f) => f.category === "modpack");
        const filtered = allFavPacks.filter((f) => {
          if (qLower) {
            const matchTitle = f.title.toLowerCase().includes(qLower);
            const matchAuthor = f.author ? f.author.toLowerCase().includes(qLower) : false;
            const matchDesc = f.description.toLowerCase().includes(qLower);
            if (!matchTitle && !matchAuthor && !matchDesc) return false;
          }
          if (lFilter && f.loaders.length > 0) {
            if (!f.loaders.some((l) => l.toLowerCase() === lFilter)) return false;
          }
          if (vFilter && f.versions.length > 0) {
            const stripPre = (s: string) => s.split(/-pre|-rc|-experimental|-snapshot|-beta|-alpha/)[0];
            const targetBase = stripPre(vFilter);
            if (!f.versions.some((v) => v === vFilter || stripPre(v) === targetBase)) return false;
          }
          return true;
        });

        filtered.sort((a, b) => {
          if (sortBy() === "newest") {
            return new Date(b.date_added).getTime() - new Date(a.date_added).getTime();
          }
          return a.title.localeCompare(b.title);
        });

        const offset = (p - 1) * PAGE_SIZE;
        const pageItems = filtered.slice(offset, offset + PAGE_SIZE);
        const hits: ModHit[] = pageItems.map((fav) => ({
          project_id: fav.project_id,
          slug: fav.slug,
          title: fav.title,
          description: fav.description,
          author: fav.author || "",
          icon_url: fav.local_icon_path ? (resolveAssetUrl(fav.local_icon_path) || fav.icon_url) : fav.icon_url,
          categories: fav.loaders,
          versions: fav.versions,
          downloads: 0,
          follows: 0,
          date_modified: fav.date_added,
          project_type: "modpack",
          version_name: fav.version_name,
          platform: fav.platform,
        } as any));

        if (token !== searchToken) return;
        setResults(hits);
        setTotalHits(filtered.length);
        return;
      }

      const offset = (p - 1) * PAGE_SIZE;
      const result =
        source === "curseforge"
          ? await searchCurseforge(q, loaderFilter(), versionFilter(), offset, PAGE_SIZE, sortBy(), "modpack")
          : await searchModpacks(q, offset, PAGE_SIZE, sortBy(), loaderFilter(), versionFilter());

      if (token !== searchToken) return;
      setResults(result.hits);
      setTotalHits(result.total_hits);
    } catch (e) {
      if (token !== searchToken) return;
      console.error("Modpack search failed:", e);
      showToast({
        title: `${modSource() === "curseforge" ? "CurseForge" : "Modrinth"} search failed`,
        message: typeof e === "string" ? e : "Couldn't load modpacks — please try again.",
        type: "error",
      });
    } finally {
      if (token === searchToken) setSearching(false);
    }
  };

  const handleSearchInput = (q: string) => {
    setQuery(q);
    setPage(1);
    clearTimeout(searchTimeout);
    searchTimeout = window.setTimeout(() => doSearch(q, 1), 300);
  };

  const clearSearch = () => {
    setQuery("");
    setPage(1);
    doSearch("", 1);
  };

  let pageTimeout: number | undefined;

  const goPage = (p: number) => {
    if (p < 1 || p > totalPages() || p === page()) return;
    setPage(p);
    setSelectedPackId(null);
    clearTimeout(pageTimeout);
    pageTimeout = window.setTimeout(() => {
      doSearch(query(), p);
    }, 150);
  };

  const handleFilterChange = () => {
    setPage(1);
    setSelectedPackId(null);
    doSearch(query(), 1);
  };

  const hasActiveFilters = () =>
    Boolean(query() || loaderFilter() || versionFilter() || sortBy() !== "relevance");

  const resetAllFilters = () => {
    setQuery("");
    setLoaderFilter("");
    setVersionFilter("");
    setSortBy("relevance");
    handleFilterChange();
  };

  // Re-run favorites view reactively if user unfavorites an item while on Favorites tab
  createEffect(() => {
    favoriteList();
    if (modSource() === "favorites") {
      doSearch(query(), page());
    }
  });

  onMount(() => {
    setDockHidden(true);
    doSearch("", 1);
  });

  // Sync native centered Pagination Dock
  createEffect(() => {
    if (totalPages() > 1) {
      setDockPagination({ current: page(), total: totalPages(), onPageChange: goPage });
    } else {
      setDockPagination(null);
    }
  });

  onCleanup(() => {
    setDockHidden(false);
    setDockPagination(null);
    clearTimeout(searchTimeout);
    clearTimeout(pageTimeout);
  });

  const getInstalledInstances = (projectId: string) =>
    (instances() || []).filter((i) => i.source_project_id === projectId);
  const getInstallCount = (projectId: string): number => getInstalledInstances(projectId).length;

  const handleInstallClick = (pack: ModHit, versionId?: string) => {
    if (getInstallCount(pack.project_id) > 0) {
      setConfirmPack({ pack, versionId });
    } else {
      doInstall(pack, versionId);
    }
  };

  const doInstall = (pack: ModHit, versionId?: string) => {
    setConfirmPack(null);

    const targetSource = (pack as any).platform || modSource();

    enqueueModpack({
      projectId: pack.project_id,
      title: pack.title,
      category: "modpack",
      meta: {
        iconUrl: pack.icon_url,
        loader: extractLoaders(pack)[0] || "",
        gameVersion: formatVersionRange(pack.versions),
        versionNumber: pack.version_name ?? undefined,
        author: pack.author,
      },
      execute: () =>
        targetSource === "curseforge"
          ? installCfModpack(pack.project_id, versionId ?? pack.latest_version ?? undefined)
          : installModpack(pack.project_id, versionId),
    });
  };

  /** Resolved modpack currently displayed in the live right-hand Inspector. */
  const inspectedPack = createMemo<ModHit | null>(() => {
    const list = results();
    if (searching() || list.length === 0) return null;
    const id = selectedPackId();
    return (id ? list.find((p) => p.project_id === id) : undefined) || list[0];
  });

  return (
    <div class="screen-enter modpack-workbench-screen">
      {/* ═══ SLIM 50px UNIFIED TOP HEADER (MATCHES INSTANCE SCREEN) ═══ */}
      <header class="inst-top-header">
        <div class="inst-top-left">
          <button
            type="button"
            class="inst-top-back tip-below tip-left"
            onClick={() => setActiveScreen("create-choose")}
            data-tip="Back to setup"
            aria-label="Back to create instance"
          >
            <IconArrowLeft />
          </button>
          <span class="inst-top-title">Browse Modpacks</span>
          <span class="inst-top-pill">
            {modSource() === "curseforge" && totalHits() >= 10000
              ? "10,000+ packs"
              : `${totalHits().toLocaleString()} ${totalHits() === 1 ? "pack" : "packs"}`}
          </span>
        </div>

        <nav class="inst-top-nav" aria-label="Modpack sources">
          <button
            type="button"
            class={`inst-top-tab ${modSource() === "modrinth" ? "active" : ""}`}
            onClick={() => handleSourceSelect("modrinth")}
          >
            <span class="mp-tab-ico mp-tab-ico--mr"><IconModrinth /></span>
            <span>Modrinth</span>
          </button>
          <button
            type="button"
            class={`inst-top-tab ${modSource() === "curseforge" ? "active" : ""}`}
            onClick={() => handleSourceSelect("curseforge")}
          >
            <span class="mp-tab-ico mp-tab-ico--cf"><IconCurseForge /></span>
            <span>CurseForge</span>
          </button>
          <button
            type="button"
            class={`inst-top-tab ${modSource() === "favorites" ? "active" : ""}`}
            onClick={() => handleSourceSelect("favorites")}
          >
            <span class={`mp-tab-ico ${modSource() === "favorites" ? "mp-tab-ico--fav" : ""}`}>
              <IconHeart filled={modSource() === "favorites"} />
            </span>
            <span>Favorites</span>
            <Show when={favoriteModpacksCount() > 0}>
              <span class="inst-top-tab-count">{favoriteModpacksCount()}</span>
            </Show>
          </button>
        </nav>

        <div class="inst-top-right">
          <Show when={hasActiveFilters()}>
            <button
              type="button"
              class="btn btn--sm"
              onClick={resetAllFilters}
            >
              Reset filters
            </button>
          </Show>
        </div>
      </header>

      {/* ═══ FULL-WIDTH 2-COLUMN WORKBENCH (LEDGER + LIVE TABBED INSPECTOR) ═══ */}
      <div class="inst-studio-canvas inst-studio-canvas--content">
        <div class="inst-content-workbench">
          {/* Left Column: Filter Row + Ledger */}
          <div class="inst-ledger-col">
            <div class="inst-content-sticky-deck">
              <div class="inst-unified-toolbar">
                <div class="inst-toolbar-left">
                  <div class="inst-search-input-wrap" style="max-width:none">
                    <span class="inst-search-icon"><IconSearch /></span>
                    <input
                      type="text"
                      class="field-control inst-search-input"
                      placeholder={
                        modSource() === "favorites"
                          ? "Search favorite modpacks..."
                          : modSource() === "modrinth"
                          ? "Search Modrinth modpacks..."
                          : "Search CurseForge modpacks..."
                      }
                      value={query()}
                      onInput={(e) => handleSearchInput(e.currentTarget.value)}
                    />
                    <Show when={query().length > 0}>
                      <button
                        type="button"
                        class="inst-search-clear tip-below"
                        onClick={clearSearch}
                        data-tip="Clear search"
                        aria-label="Clear search"
                      >
                        <IconX />
                      </button>
                    </Show>
                  </div>
                </div>

                <div class="inst-toolbar-right">
                  <Dropdown
                    prefix="Loader: "
                    value={loaderFilter()}
                    options={LOADER_OPTIONS}
                    onChange={(v) => {
                      setLoaderFilter(v);
                      handleFilterChange();
                    }}
                    width="126px"
                  />
                  <Dropdown
                    prefix="Version: "
                    value={versionFilter()}
                    options={versionOptions()}
                    searchable={true}
                    searchPlaceholder="Search versions..."
                    emptyMessage="No matching versions"
                    onChange={(v) => {
                      setVersionFilter(v);
                      handleFilterChange();
                    }}
                    width="136px"
                  />
                  <Dropdown
                    prefix="Sort: "
                    value={sortBy()}
                    options={SORT_OPTIONS}
                    onChange={(v) => {
                      setSortBy(v);
                      handleFilterChange();
                    }}
                    width="148px"
                  />
                </div>
              </div>
            </div>

            {/* Duplicate Instance Confirmation Banner */}
            <Show when={confirmPack()}>
              <div class="mp-confirm-banner">
                <div class="mp-confirm-info">
                  <span>
                    <strong>{confirmPack()!.pack.title}</strong> is already installed ({getInstallCount(confirmPack()!.pack.project_id)} {getInstallCount(confirmPack()!.pack.project_id) === 1 ? "copy" : "copies"}).
                  </span>
                </div>
                <div class="mp-confirm-acts">
                  <button
                    type="button"
                    class="btn btn--primary btn--sm"
                    onClick={() => doInstall(confirmPack()!.pack, confirmPack()!.versionId)}
                  >
                    Install Another
                  </button>
                  <button
                    type="button"
                    class="btn btn--sm"
                    onClick={() => setConfirmPack(null)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </Show>

            {/* Loading Skeleton Ledger */}
            <Show when={searching()}>
              <div class="inst-ledger">
                <For each={Array.from({ length: PAGE_SIZE })}>
                  {() => (
                    <div class="inst-ledger-row mp-ledger-skeleton">
                      <div class="mp-skel-ico" />
                      <div class="mp-skel-main">
                        <div class="mp-skel-line mp-skel-line--title" />
                        <div class="mp-skel-line mp-skel-line--desc" />
                      </div>
                      <div class="mp-skel-pill" />
                      <div class="mp-skel-btn" />
                    </div>
                  )}
                </For>
              </div>
            </Show>

            {/* Empty State */}
            <Show when={!searching() && results().length === 0}>
              <div class="browse-status-pane">
                <div class="browse-status-icon">
                  <Show when={modSource() === "favorites"} fallback={<IconLayers />}>
                    <IconHeart />
                  </Show>
                </div>
                <div class="browse-status-title">
                  {modSource() === "favorites" ? "No favorite modpacks" : "No modpacks found"}
                </div>
                <div class="browse-status-text">
                  <Show
                    when={query()}
                    fallback={
                      modSource() === "favorites"
                        ? "Click the heart icon on any modpack to bookmark it here for quick access."
                        : "No modpacks match the selected loader and version filters."
                    }
                  >
                    No modpacks match "{query()}". Try adjusting your search or resetting filters.
                  </Show>
                </div>
                <Show when={hasActiveFilters()}>
                  <button
                    type="button"
                    class="btn btn--sm"
                    style="margin-top:10px"
                    onClick={resetAllFilters}
                  >
                    Reset Filters
                  </button>
                </Show>
              </div>
            </Show>

            {/* Populated Modpack Ledger */}
            <Show when={!searching() && results().length > 0}>
              <div class="inst-ledger">
                <For each={results()}>
                  {(pack) => {
                    const count = () => getInstallCount(pack.project_id);
                    const loaders = () => extractLoaders(pack);
                    const primaryLoader = () => loaders()[0];
                    const verRange = () => formatVersionRange(pack.versions);
                    const rowSource = () =>
                      ((pack as any).platform || (modSource() === "favorites" ? "modrinth" : modSource())) as
                        | "modrinth"
                        | "curseforge";
                    const fav = () => isFavorite(rowSource(), pack.project_id);
                    const isActive = () => inspectedPack()?.project_id === pack.project_id;
                    const busy = () => isModpackQueuedOrActive(pack.project_id);

                    return (
                      <div
                        class={`inst-ledger-row ${isActive() ? "active-inspect" : ""}`}
                        onClick={() => setSelectedPackId(pack.project_id)}
                      >
                        <div class="inst-ledger-ico">
                          <Show when={pack.icon_url} fallback={<IconLayers />}>
                            <img src={pack.icon_url!} alt="" draggable={false} />
                          </Show>
                        </div>

                        <div class="inst-ledger-main">
                          <div class="inst-ledger-top">
                            <span class="inst-ledger-name">{pack.title}</span>
                            <Show when={pack.author}>
                              <span class="inst-ledger-author">by {pack.author}</span>
                            </Show>
                            <Show when={count() > 0}>
                              <span class="inst-status-pill inst-status-pill--installed">
                                <IconCheck /> Installed{count() > 1 ? ` (${count()})` : ""}
                              </span>
                            </Show>
                          </div>
                          <div class="inst-ledger-desc">{pack.description}</div>
                        </div>

                        <div class="mp-row-pills">
                          <Show when={primaryLoader()}>
                            {(ldr) => (
                              <span class="mod-card-pill">
                                {ldr().charAt(0).toUpperCase() + ldr().slice(1)}
                                {loaders().length > 1 ? ` +${loaders().length - 1}` : ""}
                              </span>
                            )}
                          </Show>
                          <Show when={verRange()}>
                            <span class="inst-ledger-meta mp-row-ver">{verRange()}</span>
                          </Show>
                        </div>

                        <Show when={pack.downloads > 0}>
                          <span class="inst-ledger-meta">{formatDownloads(pack.downloads)}</span>
                        </Show>

                        <div class="inst-ledger-acts">
                          <button
                            type="button"
                            class={`card-fav-ghost tip-left ${fav() ? "active" : ""}`}
                            data-tip={fav() ? "Unfavorite" : "Favorite"}
                            aria-label="Toggle favorite"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleFavoriteItem({
                                id: `${rowSource()}:${pack.project_id}`,
                                platform: rowSource(),
                                project_id: pack.project_id,
                                slug: pack.slug,
                                title: pack.title,
                                description: pack.description,
                                author: pack.author,
                                icon_url: pack.icon_url,
                                category: "modpack",
                                loaders: loaders(),
                                versions: pack.versions || [],
                                version_name: pack.version_name,
                                date_added: new Date().toISOString(),
                              });
                            }}
                          >
                            <IconHeart filled={fav()} />
                          </button>
                          <button
                            type="button"
                            class="btn btn--primary btn--sm"
                            disabled={busy()}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleInstallClick(pack);
                            }}
                          >
                            <Show when={!busy()}>
                              <IconPlus />
                            </Show>
                            <span>{busy() ? "Queued" : "Install"}</span>
                          </button>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>

          {/* Right Column: Live Tabbed Modpack Inspector */}
          <ModpackInspector
            pack={inspectedPack()}
            source={modSource()}
            installedInstances={
              inspectedPack() ? getInstalledInstances(inspectedPack()!.project_id) : []
            }
            busy={Boolean(inspectedPack() && isModpackQueuedOrActive(inspectedPack()!.project_id))}
            onInstall={(p, vId) => handleInstallClick(p, vId)}
            onOpenInstance={(instId) => {
              setActiveInstanceId(instId);
              setInitialInstanceTab("content");
              setActiveScreen("mods");
            }}
          />
        </div>
      </div>
    </div>
  );
};

export default BrowseModpacks;
