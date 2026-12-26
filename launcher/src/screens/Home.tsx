// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createEffect, createResource, createMemo, For, Show, onCleanup, onMount } from "solid-js";
import {
  setActiveScreen,
  setActiveInstanceId,
  setInitialInstanceTab,
  setGameLaunched,
  gameRunning,
  setGameRunning,
  launchingInstanceId,
  setLaunchingInstanceId,
  instances,
  ensureAccountOrPrompt,
  activeSkinUrl,
  setDockPagination,
  paginationPosition,
  clearGameLogs,
  showToast,
} from "../App";
import {
  launchInstance,
  listInstanceWorlds,
  getJavaNews,
  getArticleBody,
  NewsArticle,
  getSettings,
  getQuickServers,
  saveQuickServer,
  pingServer,
  InstanceSummary,
  QuickServerEntry,
  ServerPingInfo,
} from "../ipc/commands";
import { resolveAssetUrl } from "../lib/assets";
import { loaderBadgeClass, loaderLabel } from "../lib/loader";
import { formatPlaytime } from "../lib/format";
import {
  IconPlay,
  IconGlobe,
  IconGrid,
  IconLayers,
  IconPlus,
  IconExternalLink,
  IconServer,
  IconSliders,
  IconChevronUp,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
} from "../components/Icons";
import CharacterStage, { type CharacterLookTarget } from "../components/CharacterStage";
import { initVoxelEmbers } from "../lib/embers";
import { openInstancePickerModal } from "../modals/InstancePickerModal";
import { openServerRoutingModal } from "../modals/ServerRoutingModal";
import { openUrl } from "@tauri-apps/plugin-opener";

/** Format the most recent play timestamp as an ISO calendar date (`YYYY-MM-DD`). */
function relativePlayed(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/** Loader-tinted icon-tile background class. */
function bannerColor(loader: string): string {
  switch (loader) {
    case "fabric": return "fabric";
    case "quilt": return "quilt";
    case "forge": return "orange";
    case "neoforge": return "purple";
    default: return "green";
  }
}

interface NewsBadgeInfo {
  label: string;
  tagClass: string;
}

/** Categorize a news article into a distinct tag type. */
function getNewsCategory(article: NewsArticle): NewsBadgeInfo {
  const v = (article.version || "").toLowerCase();
  const t = (article.title || "").toLowerCase();

  if (v.includes("rc") || t.includes("release candidate")) {
    return { label: article.version || "Release Candidate", tagClass: "tag-rc" };
  }
  if (v.includes("pre") || t.includes("pre-release")) {
    return { label: article.version || "Pre-Release", tagClass: "tag-pre" };
  }
  if (/\d+w\d+[a-z]/.test(v) || t.includes("snapshot")) {
    return { label: article.version || "Snapshot", tagClass: "tag-snapshot" };
  }
  if (v && /^\d+\.\d+(\.\d+)?$/.test(v.trim())) {
    return { label: `Java ${article.version}`, tagClass: "tag-release" };
  }
  if (v) {
    return { label: article.version, tagClass: "tag-release" };
  }
  return { label: "Article", tagClass: "tag-article" };
}

export interface RecentWorldEntry {
  instanceId: string;
  instanceName: string;
  instanceIcon: string;
  loader: string;
  gameVersion: string;
  worldName: string;
  worldFolder: string;
  worldIcon: string | null;
  lastPlayed: string;
  playTimeSeconds: number;
}

// Persist switcher selection, quick servers, and live pings across navigation remounts.
const [dispatchMode, setDispatchMode] = createSignal<"dual" | "worlds" | "servers">("dual");
export const [selectedHeroKey, setSelectedHeroKey] = createSignal<string | null>(null);
export const [quickServers, setQuickServers] = createSignal<QuickServerEntry[]>([]);
export const [serverPings, setServerPings] = createSignal<Record<string, ServerPingInfo>>({});
let quickServersLoaded = false;
let cachedRecentWorlds: RecentWorldEntry[] = [];

/** Ping a server in the background, updating live metrics only if still present in deck. */
export function refreshServerPing(address: string) {
  pingServer(address)
    .then((info) => {
      if (quickServers().some((s) => s.address === address)) {
        setServerPings((prev) => ({ ...prev, [address]: info }));
      }
    })
    .catch(() => {});
}

/** Parse and format Minecraft server supported version range (min & max). */
export function formatServerVersion(versionName?: string | null, motd?: string | null): string | null {
  const parse = (text?: string | null): string | null => {
    if (!text) return null;
    const clean = text.replace(/§[0-9a-fk-or]/gi, "").trim();
    if (!clean) return null;
    const versionRegex = /\b(?:\d{1,2}\.\d+(?:\.\d+)?(?:\.x)?|\d{2}\.\d+)\b/gi;
    const matches = clean.match(versionRegex);
    if (!matches || matches.length === 0) {
      const fallback = clean.match(/(?:1\.\d+[\w.+*-]*)/);
      return fallback ? fallback[0] : null;
    }
    if (matches.length === 1) {
      return clean.includes(matches[0] + "+") ? `${matches[0]}+` : matches[0];
    }
    const minVer = matches[0].replace(/\.x$/, "");
    const maxVer = matches[matches.length - 1];
    return minVer === maxVer ? minVer : `${minVer} – ${maxVer}`;
  };

  return parse(versionName) || parse(motd);
}

export function cleanMotd(text?: string | null): string {
  if (!text) return "Minecraft Multiplayer Server";
  const clean = text.replace(/§[0-9a-fk-or]/gi, "").replace(/\s+/g, " ").trim();
  return clean || "Minecraft Multiplayer Server";
}

type HeroEntry =
  | { kind: "world"; key: string; world: RecentWorldEntry }
  | { kind: "server"; key: string; server: QuickServerEntry }
  | { kind: "instance"; key: string; instance: InstanceSummary };

const Home: Component = () => {
  const [news] = createResource(getJavaNews);
  const [newsFilter, setNewsFilter] = createSignal<"all" | "releases" | "snapshots" | "articles">("all");
  const [newsPage, setNewsPage] = createSignal(1);
  const [newsGridLayout, setNewsGridLayout] = createSignal<{ cols: number; rows: number }>({ cols: 4, rows: 2 });
  const [activeSection, setActiveSection] = createSignal<"stage" | "news">("stage");
  const [switcherPage, setSwitcherPage] = createSignal(0);
  const [switcherSlots, setSwitcherSlots] = createSignal(4);

  const [selectedArticle, setSelectedArticle] = createSignal<NewsArticle | null>(null);
  const [articleBody, setArticleBody] = createSignal<string>("");
  const [loadingArticle, setLoadingArticle] = createSignal(false);
  const [heroLookTarget, setHeroLookTarget] = createSignal<CharacterLookTarget>("idle");
  let scrollerEl: HTMLDivElement | undefined;
  let heroStageEl: HTMLElement | undefined;
  let heroEmberCanvas: HTMLCanvasElement | undefined;
  let switcherWrapEl: HTMLDivElement | undefined;
  let newsBodyEl: HTMLDivElement | undefined;
  let snapLockUntil = 0;

  const computeNewsGridLayout = () => {
    if (!newsBodyEl) return;
    const w = newsBodyEl.clientWidth;
    const h = newsBodyEl.clientHeight;
    if (w <= 0 || h <= 0) return;
    const GAP = 14;
    const MIN_CARD_W = 240;
    const MAX_COLS = 4;
    const cols = Math.min(MAX_COLS, Math.max(1, Math.floor((w + GAP) / (MIN_CARD_W + GAP))));
    const colW = (w - GAP * (cols - 1)) / cols;
    const cardH = colW * (10 / 16);
    const rows = Math.max(1, Math.min(3, Math.floor((h + GAP) / (cardH + GAP))));
    const prev = newsGridLayout();
    if (prev.cols !== cols || prev.rows !== rows) {
      setNewsGridLayout({ cols, rows });
    }
  };

  const computeSwitcherSlots = () => {
    const w = switcherWrapEl?.clientWidth ?? window.innerWidth;
    const slots = w >= 1020 ? 4 : w >= 720 ? 3 : 2;
    if (slots !== switcherSlots()) setSwitcherSlots(slots);
  };

  const scrollToSection = (target: "stage" | "news") => {
    if (!scrollerEl) return;
    snapLockUntil = performance.now() + 420;
    setActiveSection(target);
    scrollerEl.scrollTo({
      top: target === "news" ? scrollerEl.clientHeight : 0,
      behavior: "smooth",
    });
  };

  const handleScrollerScroll = () => {
    if (!scrollerEl || performance.now() < snapLockUntil) return;
    const h = scrollerEl.clientHeight;
    if (h <= 0) return;
    setActiveSection(scrollerEl.scrollTop >= h * 0.45 ? "news" : "stage");
  };

  const handleScrollerWheel = (e: WheelEvent) => {
    if (selectedArticle()) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (Math.abs(e.deltaY) < 10) return;

    const now = performance.now();
    if (now < snapLockUntil) {
      e.preventDefault();
      return;
    }

    if (e.deltaY > 0 && activeSection() === "stage") {
      e.preventDefault();
      scrollToSection("news");
    } else if (e.deltaY < 0 && activeSection() === "news") {
      e.preventDefault();
      scrollToSection("stage");
    }
  };

  onMount(() => {
    const onResize = () => {
      computeNewsGridLayout();
      computeSwitcherSlots();
      if (scrollerEl && activeSection() === "news") {
        scrollerEl.scrollTop = scrollerEl.clientHeight;
      }
    };
    window.addEventListener("resize", onResize);
    onCleanup(() => window.removeEventListener("resize", onResize));

    const ro = new ResizeObserver(() => {
      computeNewsGridLayout();
      computeSwitcherSlots();
      if (scrollerEl && activeSection() === "news" && performance.now() >= snapLockUntil) {
        scrollerEl.scrollTop = scrollerEl.clientHeight;
      }
    });
    if (scrollerEl) ro.observe(scrollerEl);
    if (newsBodyEl) ro.observe(newsBodyEl);
    if (switcherWrapEl) ro.observe(switcherWrapEl);
    onCleanup(() => ro.disconnect());
    requestAnimationFrame(() => {
      computeNewsGridLayout();
      computeSwitcherSlots();
    });

    const onKeyNav = (e: KeyboardEvent) => {
      if (selectedArticle()) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "PageDown" && activeSection() === "stage") {
        e.preventDefault();
        scrollToSection("news");
      } else if (e.key === "PageUp" && activeSection() === "news") {
        e.preventDefault();
        scrollToSection("stage");
      }
    };
    window.addEventListener("keydown", onKeyNav);
    onCleanup(() => window.removeEventListener("keydown", onKeyNav));

    if (heroEmberCanvas && heroStageEl) {
      const destroyEmbers = initVoxelEmbers(heroEmberCanvas, heroStageEl, {
        count: 68,
        vpX: 0.5,
        vpY: 0.46,
        floorOrigin: true,
      });
      onCleanup(destroyEmbers);
    }
  });

  onMount(async () => {
    let list = quickServers();
    if (!quickServersLoaded) {
      try {
        list = await getQuickServers();
        setQuickServers(list);
        quickServersLoaded = true;
      } catch (err) {
        console.error("Failed to load quick servers:", err);
      }
    }
    for (const s of list) refreshServerPing(s.address);
  });

  createEffect(() => {
    if (!selectedArticle()) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        setSelectedArticle(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => window.removeEventListener("keydown", onKey, true));
  });

  const handleModalClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    const anchor = target?.closest("a") as HTMLAnchorElement | null;
    if (anchor && anchor.href) {
      e.preventDefault();
      openUrl(anchor.href);
    }
  };

  const openArticle = async (article: NewsArticle) => {
    setSelectedArticle(article);
    setArticleBody("");
    if (!article.body) return;
    setLoadingArticle(true);
    try {
      const body = await getArticleBody(article.body);
      setArticleBody(body);
    } catch {
      setArticleBody("");
    } finally {
      setLoadingArticle(false);
    }
  };

  const formatArticleDate = (iso: string): string => {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  };

  const filteredNews = createMemo(() => {
    const all = news() || [];
    const filter = newsFilter();
    if (filter === "all") return all;
    return all.filter((a) => {
      const cat = getNewsCategory(a);
      if (filter === "releases") {
        return cat.tagClass === "tag-release" || cat.tagClass === "tag-rc" || cat.tagClass === "tag-pre";
      }
      if (filter === "snapshots") return cat.tagClass === "tag-snapshot";
      if (filter === "articles") return cat.tagClass === "tag-article";
      return true;
    });
  });

  const newsPageCapacity = () => {
    const layout = newsGridLayout();
    return Math.max(1, layout.cols * layout.rows);
  };
  const totalNewsPages = () => Math.ceil((filteredNews()?.length || 0) / newsPageCapacity());
  const visibleNews = () => {
    const all = filteredNews();
    const cap = newsPageCapacity();
    const start = (newsPage() - 1) * cap;
    return all.slice(start, start + cap);
  };

  createEffect(() => {
    newsFilter();
    setNewsPage(1);
  });

  createEffect(() => {
    const total = totalNewsPages();
    if (newsPage() > total) setNewsPage(Math.max(1, total));
  });

  createEffect(() => {
    if (activeSection() === "news" && totalNewsPages() > 1) {
      setDockPagination({ current: newsPage(), total: totalNewsPages(), onPageChange: setNewsPage });
    } else {
      setDockPagination(null);
    }
  });
  onCleanup(() => setDockPagination(null));

  const [settings, { refetch: refetchSettings }] = createResource(getSettings);
  let skipInitialSettingsRefetch = true;
  createEffect(() => {
    instances();
    if (skipInitialSettingsRefetch) {
      skipInitialSettingsRefetch = false;
      return;
    }
    refetchSettings();
  });
  createEffect(() => {
    const onSettingsChanged = () => refetchSettings();
    window.addEventListener("vermeil-settings-changed", onSettingsChanged);
    onCleanup(() => window.removeEventListener("vermeil-settings-changed", onSettingsChanged));
  });

  const [recentWorlds] = createResource(
    instances,
    async (insts) => {
      if (!insts || insts.length === 0) return [];

      const topInsts = insts.slice(0, 10);
      const results = await Promise.allSettled(
        topInsts.map(async (inst) => {
          const worlds = await listInstanceWorlds(inst.id);
          return worlds.map((w) => ({
            instanceId: inst.id,
            instanceName: inst.name,
            instanceIcon: inst.icon,
            loader: inst.loader.type,
            gameVersion: inst.game_version,
            worldName: w.name.replace(/§[0-9a-fk-or]/gi, "").trim() || w.folder_name,
            worldFolder: w.folder_name,
            worldIcon: w.icon,
            lastPlayed: w.last_played,
            playTimeSeconds: w.play_time_seconds,
          }));
        })
      );

      const allWorlds = results.flatMap((res) => (res.status === "fulfilled" ? res.value : []));
      allWorlds.sort((a, b) => b.lastPlayed.localeCompare(a.lastPlayed));
      const top6 = allWorlds.slice(0, 6);
      cachedRecentWorlds = top6;
      return top6;
    },
    { initialValue: cachedRecentWorlds }
  );

  const onlineServersCount = createMemo(() => {
    const pings = serverPings();
    return Object.values(pings).filter((p) => p.is_online).length;
  });

  const handlePlayWorld = async (
    instanceId: string,
    worldFolder?: string,
    worldName?: string,
    gameVersion?: string
  ) => {
    if (!await ensureAccountOrPrompt()) return;
    if (launchingInstanceId()) {
      showToast({ title: "Launching in progress", message: "Please wait for the current launch to finish.", type: "info" });
      return;
    }
    if (gameRunning()) {
      showToast({ title: "Game already running", message: "Another game instance is currently active. Please close it first.", type: "info" });
      return;
    }
    setActiveInstanceId(instanceId);
    setLaunchingInstanceId(instanceId);
    setGameRunning(true);
    setInitialInstanceTab("logs");
    setGameLaunched(true);
    setActiveScreen("mods");
    clearGameLogs(instanceId);

    if (worldName) {
      const isModern = (() => {
        if (!gameVersion) return true;
        const match = gameVersion.match(/^(\d+)\.(\d+)/);
        if (!match) return true;
        const major = parseInt(match[1], 10);
        const minor = parseInt(match[2], 10);
        return major > 1 || (major === 1 && minor >= 20);
      })();

      if (!isModern) {
        showToast({
          title: "Direct Join: MC 1.20+ Required",
          message: `MC ${gameVersion} doesn't support quick play. Opening to title screen.`,
          type: "info",
        });
      } else {
        showToast({
          title: "Resuming World",
          message: `Launching into ${worldName}...`,
          type: "info",
        });
      }
    }

    try {
      await launchInstance(instanceId, worldFolder);
    } catch (e) {
      setGameRunning(false);
      console.error("Failed to launch instance for world:", e);
      showToast({
        title: "Launch Failed",
        message: String(e),
        type: "error",
      });
    } finally {
      setLaunchingInstanceId(null);
    }
  };

  const launchServerWithInstance = async (instanceId: string, serverAddress: string, serverName: string) => {
    if (!await ensureAccountOrPrompt()) return;
    if (launchingInstanceId()) {
      showToast({ title: "Launching in progress", message: "Please wait for the current launch to finish.", type: "info" });
      return;
    }
    if (gameRunning()) {
      showToast({ title: "Game already running", message: "Another game instance is currently active. Please close it first.", type: "info" });
      return;
    }

    const inst = (instances() ?? []).find((i) => i.id === instanceId);
    const gameVersion = inst?.game_version;

    const isModern = (() => {
      if (!gameVersion) return true;
      const match = gameVersion.match(/^(\d+)\.(\d+)/);
      if (!match) return true;
      const major = parseInt(match[1], 10);
      const minor = parseInt(match[2], 10);
      return major > 1 || (major === 1 && minor >= 20);
    })();

    if (!isModern) {
      showToast({
        title: "Direct Join: MC 1.20+ Required",
        message: `MC ${gameVersion || "older"} doesn't support quick play. Opening to title screen.`,
        type: "info",
      });
    } else {
      showToast({
        title: "Quick Joining Server",
        message: `Connecting to ${serverName} (${serverAddress})...`,
        type: "info",
      });
    }

    setActiveInstanceId(instanceId);
    setLaunchingInstanceId(instanceId);
    setGameRunning(true);
    setInitialInstanceTab("logs");
    setGameLaunched(true);
    setActiveScreen("mods");
    clearGameLogs(instanceId);

    try {
      await launchInstance(instanceId, undefined, serverAddress);
    } catch (e) {
      setGameRunning(false);
      console.error("Failed to launch instance for server quick join:", e);
      showToast({
        title: "Launch Failed",
        message: String(e),
        type: "error",
      });
    } finally {
      setLaunchingInstanceId(null);
    }
  };

  const handleJoinServer = async (server: QuickServerEntry) => {
    if (!await ensureAccountOrPrompt()) return;
    if (launchingInstanceId()) {
      showToast({ title: "Launching in progress", message: "Please wait for the current launch to finish.", type: "info" });
      return;
    }
    if (gameRunning()) {
      showToast({ title: "Game already running", message: "Another game instance is currently active. Please close it first.", type: "info" });
      return;
    }

    const allInst = instances() ?? [];
    if (allInst.length === 0) {
      showToast({ title: "No instances found", message: "Please create a Minecraft instance first.", type: "warning" });
      return;
    }

    if (server.linked_instance_id && allInst.some((i) => i.id === server.linked_instance_id)) {
      await launchServerWithInstance(server.linked_instance_id, server.address, server.name);
      return;
    }

    openInstancePickerModal(
      {
        name: server.name,
        address: server.address,
        versionRange: formatServerVersion(
          serverPings()[server.address]?.version_name || server.last_ping_version,
          serverPings()[server.address]?.motd || server.last_ping_motd
        ),
        onConfirm: async (chosenInstId: string, remember: boolean) => {
          if (remember) {
            const updated: QuickServerEntry = {
              ...server,
              linked_instance_id: chosenInstId,
            };
            try {
              await saveQuickServer(updated);
              setQuickServers((prev) => prev.map((s) => (s.address === server.address ? updated : s)));
            } catch (err) {
              console.error("Failed to save remembered instance for server:", err);
            }
          }
          await launchServerWithInstance(chosenInstId, server.address, server.name);
        },
      },
      server.linked_instance_id
    );
  };

  const headerSummary = createMemo(() => {
    const list = instances() ?? [];
    const sett = settings();
    const currentInstPlaySeconds = list.reduce((acc, i) => acc + (i.total_play_seconds || 0), 0);
    const globalPlaySeconds = sett?.lifetime_play_seconds ?? 0;
    const totalPlaySeconds = Math.max(currentInstPlaySeconds, globalPlaySeconds);

    const totalMods = list.reduce((acc, i) => acc + (i.mod_count || 0), 0);

    return {
      count: list.length,
      totalMods,
      totalPlaytime: formatPlaytime(totalPlaySeconds),
    };
  });

  const showingInstancesFallback = createMemo(
    () => (recentWorlds() ?? []).length === 0 && (instances() ?? []).length > 0
  );

  const allHeroItems = createMemo<HeroEntry[]>(() => {
    const worlds: HeroEntry[] = (recentWorlds() ?? []).map((world) => ({
      kind: "world",
      key: `w:${world.instanceId}:${world.worldFolder}`,
      world,
    }));
    const servers: HeroEntry[] = quickServers().map((server) => ({
      kind: "server",
      key: `s:${server.address}`,
      server,
    }));
    if (worlds.length === 0) {
      const insts: HeroEntry[] = (instances() ?? []).slice(0, 6).map((instance) => ({
        kind: "instance",
        key: `i:${instance.id}`,
        instance,
      }));
      return [...servers, ...insts];
    }
    return [...worlds, ...servers];
  });

  const filteredHeroItems = createMemo<HeroEntry[]>(() => {
    const mode = dispatchMode();
    if (mode === "worlds") {
      return allHeroItems().filter((i) => i.kind === "world" || i.kind === "instance");
    }
    if (mode === "servers") return allHeroItems().filter((i) => i.kind === "server");
    return allHeroItems();
  });

  const switcherTotalPages = createMemo(() =>
    Math.max(1, Math.ceil(filteredHeroItems().length / switcherSlots()))
  );

  createEffect(() => {
    dispatchMode();
    setSwitcherPage(0);
  });

  createEffect(() => {
    const maxPage = switcherTotalPages() - 1;
    if (switcherPage() > maxPage) setSwitcherPage(Math.max(0, maxPage));
  });

  const visibleHeroItems = createMemo<HeroEntry[]>(() => {
    const slots = switcherSlots();
    const start = switcherPage() * slots;
    return filteredHeroItems().slice(start, start + slots);
  });

  const activeHero = createMemo<HeroEntry | null>(() => {
    const all = allHeroItems();
    if (all.length === 0) return null;
    const key = selectedHeroKey();
    if (key) {
      const found = all.find((i) => i.key === key);
      if (found) return found;
    }
    return all[0];
  });

  const launchHeroEntry = (entry: HeroEntry) => {
    if (entry.kind === "world") {
      const w = entry.world;
      handlePlayWorld(w.instanceId, w.worldFolder, w.worldName, w.gameVersion);
    } else if (entry.kind === "instance") {
      handlePlayWorld(entry.instance.id);
    } else {
      handleJoinServer(entry.server);
    }
  };

  const isHeroLaunching = () => Boolean(launchingInstanceId());

  return (
    <div class="screen-enter home-screen">
      <div
        class="home-snap-scroller"
        ref={scrollerEl}
        onScroll={handleScrollerScroll}
        onWheel={handleScrollerWheel}
      >
        {/* ═══ STAGE 1: FULL-VIEWPORT CONSOLE LAUNCH STAGE ═══ */}
        <section ref={heroStageEl} class="hero-stage">
        <canvas ref={heroEmberCanvas} class="hero-ember-canvas" aria-hidden="true" />

        <div class="home-container hero-inner">
          <div class="hero-top">
            {/* Left: Selected World / Server Spotlight */}
            <div class="hero-spotlight">
              <Show
                when={activeHero()}
                fallback={
                  <>
                    <div class="hero-eyebrow">
                      <span class="hero-eyebrow-dot" />
                      <span>Ready to Play</span>
                    </div>
                    <h1 class="hero-title">Welcome to Vermeil</h1>
                    <div class="hero-meta-line">
                      <span>Create an instance or add a multiplayer server to launch directly from Home.</span>
                    </div>
                    <div class="hero-actions">
                      <button
                        type="button"
                        class="btn btn--primary btn--hero"
                        onClick={() => setActiveScreen("create-choose")}
                      >
                        <IconPlus />
                        <span>New Instance</span>
                      </button>
                      <button
                        type="button"
                        class="btn btn--hero-secondary"
                        onClick={() => setActiveScreen("library")}
                      >
                        <IconGrid />
                        <span>Open Library</span>
                      </button>
                    </div>
                  </>
                }
              >
                {(heroAccessor) => {
                  const hero = heroAccessor();
                  if (hero.kind === "instance") {
                    const inst = hero.instance;
                    const loaderKey = inst.loader.type || "vanilla";
                    return (
                      <>
                        <div class="hero-eyebrow">
                          <span class="hero-eyebrow-dot" />
                          <span>
                            Ready to Launch
                            {relativePlayed(inst.last_played) ? ` · ${relativePlayed(inst.last_played)}` : " · Installed Instance"}
                          </span>
                        </div>
                        <h1 class="hero-title">{inst.name}</h1>
                        <div class="hero-meta-line">
                          <span class={`badge badge--loader ${loaderBadgeClass(loaderKey)}`}>
                            {loaderLabel(loaderKey)} {inst.game_version}
                          </span>
                          <span>
                            {inst.mod_count} {inst.mod_count === 1 ? "Mod" : "Mods"}
                          </span>
                          <span class="hero-meta-sep">·</span>
                          <span>
                            {inst.total_play_seconds > 0
                              ? `${formatPlaytime(inst.total_play_seconds)} played`
                              : "No worlds saved yet"}
                          </span>
                        </div>
                        <div class="hero-actions">
                          <button
                            type="button"
                            class="btn btn--primary btn--hero"
                            disabled={isHeroLaunching()}
                            onClick={() => launchHeroEntry(hero)}
                          >
                            <IconPlay />
                            <span>{isHeroLaunching() ? "Launching..." : "Play Instance"}</span>
                          </button>
                          <button
                            type="button"
                            class="btn btn--hero-icon tip-below"
                            data-tip="Open Instance"
                            aria-label="Open Instance"
                            onClick={() => {
                              setActiveInstanceId(inst.id);
                              setInitialInstanceTab("content");
                              setActiveScreen("mods");
                            }}
                          >
                            <IconSliders />
                          </button>
                        </div>
                      </>
                    );
                  }

                  if (hero.kind === "world") {
                    const w = hero.world;
                    return (
                      <>
                        <div class="hero-eyebrow">
                          <span class="hero-eyebrow-dot" />
                          <span>
                            Continue Playing
                            {relativePlayed(w.lastPlayed) ? ` · ${relativePlayed(w.lastPlayed)}` : ""}
                          </span>
                        </div>
                        <h1 class="hero-title">{w.worldName}</h1>
                        <div class="hero-meta-line">
                          <span class={`badge badge--loader ${loaderBadgeClass(w.loader)}`}>
                            {loaderLabel(w.loader)} {w.gameVersion}
                          </span>
                          <span>{w.instanceName}</span>
                          <Show when={w.playTimeSeconds > 0}>
                            <span class="hero-meta-sep">·</span>
                            <span>{formatPlaytime(w.playTimeSeconds)} played</span>
                          </Show>
                        </div>
                        <div class="hero-actions">
                          <button
                            type="button"
                            class="btn btn--primary btn--hero"
                            disabled={isHeroLaunching()}
                            onClick={() => launchHeroEntry(hero)}
                          >
                            <IconPlay />
                            <span>{isHeroLaunching() ? "Launching..." : "Play World"}</span>
                          </button>
                          <button
                            type="button"
                            class="btn btn--hero-icon tip-below"
                            data-tip="Open Instance"
                            aria-label="Open Instance"
                            onClick={() => {
                              setActiveInstanceId(w.instanceId);
                              setInitialInstanceTab("content");
                              setActiveScreen("mods");
                            }}
                          >
                            <IconSliders />
                          </button>
                        </div>
                      </>
                    );
                  }

                  const srv = hero.server;
                  const ping = () => serverPings()[srv.address];
                  const linkedInst = () =>
                    (instances() ?? []).find((i) => i.id === srv.linked_instance_id) ?? null;
                  const sameNameAndIp = () =>
                    srv.name.trim().toLowerCase() === srv.address.trim().toLowerCase();
                  const versionLabel = () =>
                    formatServerVersion(
                      ping()?.version_name || srv.last_ping_version,
                      ping()?.motd || srv.last_ping_motd
                    );

                  return (
                    <>
                      <div class="hero-eyebrow">
                        <span class={`hero-eyebrow-dot ${ping()?.is_online ? "hero-eyebrow-dot--ok" : ""}`} />
                        <span>
                          Multiplayer Server
                          {ping()?.players_online != null
                            ? ` · ${ping()!.players_online!.toLocaleString()} Online`
                            : ""}
                        </span>
                      </div>
                      <h1 class="hero-title">{srv.name}</h1>
                      <div class="hero-meta-line">
                        <Show when={ping()?.ping_ms != null}>
                          <span class="hero-tag hero-tag--ok">
                            <span class="hero-tag-dot" />
                            {ping()!.ping_ms} ms
                          </span>
                        </Show>
                        <Show when={versionLabel()}>
                          {(ver) => <span class="hero-tag">MC {ver()}</span>}
                        </Show>
                        <Show when={!sameNameAndIp()}>
                          <span>{srv.address}</span>
                        </Show>
                        <button
                          type="button"
                          class="hero-tag hero-tag--route"
                          onClick={() => openServerRoutingModal({ focusAddress: srv.address })}
                        >
                          <IconLayers />
                          <span>
                            {linkedInst() ? `via ${linkedInst()!.name}` : "Ask instance on join"}
                          </span>
                        </button>
                      </div>
                      <div class="hero-actions">
                        <button
                          type="button"
                          class="btn btn--primary btn--hero"
                          disabled={isHeroLaunching()}
                          onClick={() => launchHeroEntry(hero)}
                        >
                          <IconPlay />
                          <span>{isHeroLaunching() ? "Connecting..." : "Join Server"}</span>
                        </button>
                        <button
                          type="button"
                          class="btn btn--hero-icon tip-below"
                          data-tip="Server Settings"
                          aria-label="Server Settings"
                          onClick={() => openServerRoutingModal({ focusAddress: srv.address })}
                        >
                          <IconSliders />
                        </button>
                      </div>
                    </>
                  );
                }}
              </Show>
            </div>

            {/* Right: Callout stat leaders + interactive head-tracking 3D character */}
            <div class="hero-avatar-stage">
              <div
                class="hero-callout-stack"
                onMouseLeave={() => setHeroLookTarget("idle")}
              >
                <button
                  type="button"
                  class="hero-callout-item"
                  onMouseEnter={() => setHeroLookTarget("top-left")}
                  onFocus={() => setHeroLookTarget("top-left")}
                  onBlur={() => setHeroLookTarget("idle")}
                  onClick={() => setActiveScreen("account")}
                >
                  <div class="hero-callout-text">
                    <span class="hero-callout-label">Playtime</span>
                    <span class="hero-callout-val">{headerSummary()?.totalPlaytime ?? "0m"}</span>
                  </div>
                  <span class="hero-callout-leader" aria-hidden="true">
                    <span class="hero-callout-line" />
                    <span class="hero-callout-node" />
                  </span>
                </button>
                <button
                  type="button"
                  class="hero-callout-item"
                  onMouseEnter={() => setHeroLookTarget("mid-left")}
                  onFocus={() => setHeroLookTarget("mid-left")}
                  onBlur={() => setHeroLookTarget("idle")}
                  onClick={() => setActiveScreen("library")}
                >
                  <div class="hero-callout-text">
                    <span class="hero-callout-label">Instances</span>
                    <span class="hero-callout-val">
                      {headerSummary()?.count ?? 0} Installed
                    </span>
                  </div>
                  <span class="hero-callout-leader" aria-hidden="true">
                    <span class="hero-callout-line" />
                    <span class="hero-callout-node" />
                  </span>
                </button>
                <button
                  type="button"
                  class="hero-callout-item"
                  onMouseEnter={() => setHeroLookTarget("bottom-left")}
                  onFocus={() => setHeroLookTarget("bottom-left")}
                  onBlur={() => setHeroLookTarget("idle")}
                  onClick={() => setActiveScreen("library")}
                >
                  <div class="hero-callout-text">
                    <span class="hero-callout-label">Content</span>
                    <span class="hero-callout-val">
                      {headerSummary()?.totalMods ?? 0}{" "}
                      {(headerSummary()?.totalMods ?? 0) === 1 ? "Mod" : "Mods"}
                    </span>
                  </div>
                  <span class="hero-callout-leader" aria-hidden="true">
                    <span class="hero-callout-line" />
                    <span class="hero-callout-node" />
                  </span>
                </button>
              </div>
              <div class="hero-character-canvas-wrap">
                <CharacterStage skinUrl={activeSkinUrl()} lookTarget={heroLookTarget()} />
              </div>
            </div>
          </div>

          {/* Bottom Unified Quick-Switch Deck */}
          <div class="switcher-wrap" ref={switcherWrapEl}>
            <div class="switcher-head">
              <div class="segmented">
                <button
                  type="button"
                  class={`seg-btn ${dispatchMode() === "dual" ? "active" : ""}`}
                  onClick={() => setDispatchMode("dual")}
                >
                  All Recent
                </button>
                <button
                  type="button"
                  class={`seg-btn ${dispatchMode() === "worlds" ? "active" : ""}`}
                  onClick={() => setDispatchMode("worlds")}
                >
                  {showingInstancesFallback()
                    ? `Instances (${(instances() ?? []).length})`
                    : `Worlds (${(recentWorlds() ?? []).length})`}
                </button>
                <button
                  type="button"
                  class={`seg-btn ${dispatchMode() === "servers" ? "active" : ""}`}
                  onClick={() => setDispatchMode("servers")}
                >
                  Servers ({quickServers().length})
                  <Show when={onlineServersCount() > 0}>
                    <span class="seg-online-dot" />
                  </Show>
                </button>
              </div>

              <div class="switcher-actions">
                <Show when={switcherTotalPages() > 1}>
                  <div class="switcher-pager">
                    <button
                      type="button"
                      class="btn btn--sm btn--icon"
                      disabled={switcherPage() <= 0}
                      aria-label="Previous quick-switch page"
                      onClick={() => setSwitcherPage((p) => Math.max(0, p - 1))}
                    >
                      <IconChevronLeft />
                    </button>
                    <span class="switcher-pager-count">
                      {switcherPage() + 1} / {switcherTotalPages()}
                    </span>
                    <button
                      type="button"
                      class="btn btn--sm btn--icon"
                      disabled={switcherPage() >= switcherTotalPages() - 1}
                      aria-label="Next quick-switch page"
                      onClick={() => setSwitcherPage((p) => Math.min(switcherTotalPages() - 1, p + 1))}
                    >
                      <IconChevronRight />
                    </button>
                  </div>
                </Show>
                <button
                  type="button"
                  class="btn btn--sm"
                  onClick={() =>
                    openServerRoutingModal({ focusAddInput: quickServers().length === 0 })
                  }
                >
                  <Show when={quickServers().length > 0} fallback={<IconPlus />}>
                    <IconSliders />
                  </Show>
                  <span>{quickServers().length > 0 ? "Manage Servers" : "Add Server"}</span>
                </button>
              </div>
            </div>

            <div
              class="switcher-rail"
              style={{ "--sw-cols": String(switcherSlots()) }}
            >
              <For each={visibleHeroItems()}>
                {(entry) => {
                  const isSelected = () => activeHero()?.key === entry.key;
                  if (entry.kind === "instance") {
                    const inst = entry.instance;
                    const loaderKey = inst.loader.type || "vanilla";
                    const iconSrc = () => resolveAssetUrl(inst.icon);
                    return (
                      <div
                        class={`sw-tile sw-tile--${loaderKey} ${isSelected() ? "selected" : ""}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => setSelectedHeroKey(entry.key)}
                        onDblClick={() => launchHeroEntry(entry)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSelectedHeroKey(entry.key);
                          }
                        }}
                      >
                        <div class={`sw-art ${bannerColor(loaderKey)}`}>
                          <Show when={iconSrc()} fallback={<IconLayers />}>
                            {(src) => <img src={src()} alt="" draggable={false} />}
                          </Show>
                        </div>
                        <div class="sw-body">
                          <div class="sw-body-top">
                            <span class="sw-kicker">
                              {loaderLabel(loaderKey)} {inst.game_version}
                            </span>
                            <button
                              type="button"
                              class="sw-go tip-right"
                              aria-label={`Play ${inst.name}`}
                              data-tip={`Play ${inst.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                launchHeroEntry(entry);
                              }}
                            >
                              <IconPlay />
                            </button>
                          </div>
                          <div class="sw-info">
                            <div class="sw-name">{inst.name}</div>
                            <div class="sw-sub">
                              <span class="sw-sub-inst">
                                {inst.mod_count} {inst.mod_count === 1 ? "Mod" : "Mods"} · Ready to launch
                              </span>
                            </div>
                          </div>
                          <div class="sw-foot">
                            <span>
                              {inst.total_play_seconds > 0
                                ? `${formatPlaytime(inst.total_play_seconds)} played`
                                : "Instance"}
                            </span>
                            <Show when={isSelected()}>
                              <span class="sw-foot-active">Selected</span>
                            </Show>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  if (entry.kind === "world") {
                    const w = entry.world;
                    const loaderKey = w.loader || "vanilla";
                    return (
                      <div
                        class={`sw-tile sw-tile--${loaderKey} ${isSelected() ? "selected" : ""}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => setSelectedHeroKey(entry.key)}
                        onDblClick={() => launchHeroEntry(entry)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSelectedHeroKey(entry.key);
                          }
                        }}
                      >
                        <div class={`sw-art ${bannerColor(loaderKey)}`}>
                          <Show when={w.worldIcon} fallback={<IconGlobe />}>
                            <img src={w.worldIcon!} alt="" draggable={false} />
                          </Show>
                        </div>
                        <div class="sw-body">
                          <div class="sw-body-top">
                            <span class="sw-kicker">
                              {loaderLabel(loaderKey)} {w.gameVersion}
                            </span>
                            <button
                              type="button"
                              class="sw-go tip-right"
                              aria-label={`Play ${w.worldName}`}
                              data-tip={`Play ${w.worldName}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                launchHeroEntry(entry);
                              }}
                            >
                              <IconPlay />
                            </button>
                          </div>
                          <div class="sw-info">
                            <div class="sw-name">{w.worldName}</div>
                            <div class="sw-sub">
                              <span class="sw-sub-inst">{w.instanceName}</span>
                            </div>
                          </div>
                          <div class="sw-foot">
                            <span>{w.playTimeSeconds > 0 ? `${formatPlaytime(w.playTimeSeconds)} played` : "World"}</span>
                            <Show when={isSelected()}>
                              <span class="sw-foot-active">Selected</span>
                            </Show>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  const srv = entry.server;
                  const ping = () => serverPings()[srv.address];
                  const srvIcon = () => ping()?.favicon || srv.favicon;
                  const linkedInst = () =>
                    (instances() ?? []).find((i) => i.id === srv.linked_instance_id) ?? null;
                  const srvSubLabel = () =>
                    linkedInst()
                      ? `via ${linkedInst()!.name}`
                      : srv.name.trim().toLowerCase() === srv.address.trim().toLowerCase()
                        ? "Ask instance on join"
                        : srv.address;
                  return (
                    <div
                      class={`sw-tile sw-tile--server ${isSelected() ? "selected" : ""}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedHeroKey(entry.key)}
                      onDblClick={() => launchHeroEntry(entry)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedHeroKey(entry.key);
                        }
                      }}
                    >
                      <div class="sw-art sw-art--server">
                        <Show when={srvIcon()} fallback={<IconServer />}>
                          {(icon) => <img src={icon()} alt="" draggable={false} decoding="sync" />}
                        </Show>
                      </div>
                      <div class="sw-body">
                        <div class="sw-body-top">
                          <Show
                            when={ping()?.ping_ms != null}
                            fallback={<span class="sw-kicker">Server</span>}
                          >
                            <span class="sw-kicker sw-kicker--live">
                              <span class="sw-live-dot" />
                              {ping()!.ping_ms}ms
                            </span>
                          </Show>
                          <button
                            type="button"
                            class="sw-go tip-right"
                            aria-label={`Join ${srv.name}`}
                            data-tip={`Join ${srv.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              launchHeroEntry(entry);
                            }}
                          >
                            <IconPlay />
                          </button>
                        </div>
                        <div class="sw-info">
                          <div class="sw-name">{srv.name}</div>
                          <div class="sw-sub">
                            <span class="sw-sub-inst">{srvSubLabel()}</span>
                          </div>
                        </div>
                        <div class="sw-foot">
                          <span>
                            {ping()?.players_online != null
                              ? `${ping()!.players_online!.toLocaleString()} online`
                              : "Quick Join"}
                          </span>
                          <Show when={isSelected()}>
                            <span class="sw-foot-active">Selected</span>
                          </Show>
                        </div>
                      </div>
                    </div>
                  );
                }}
              </For>

              {/* Actionable 104px ghost slot when no instances exist */}
              <Show
                when={
                  dispatchMode() !== "servers" &&
                  (instances() ?? []).length === 0 &&
                  (recentWorlds() ?? []).length === 0
                }
              >
                <button
                  type="button"
                  class="sw-ghost-tile"
                  onClick={() => setActiveScreen("create-choose")}
                >
                  <span class="sw-ghost-icon">
                    <IconPlus />
                  </span>
                  <span class="sw-ghost-text">
                    <span class="sw-ghost-title">Create Instance</span>
                    <span class="sw-ghost-sub">Install Vanilla, Fabric, or a Modpack</span>
                  </span>
                </button>
              </Show>

              {/* Connected 104px ghost slot for adding a server when deck has room */}
              <Show
                when={
                  dispatchMode() !== "worlds" &&
                  quickServers().length < 6 &&
                  switcherPage() >= switcherTotalPages() - 1 &&
                  visibleHeroItems().length < switcherSlots()
                }
              >
                <button
                  type="button"
                  class="sw-ghost-tile"
                  onClick={() => openServerRoutingModal({ focusAddInput: true })}
                >
                  <span class="sw-ghost-icon">
                    <IconPlus />
                  </span>
                  <span class="sw-ghost-text">
                    <span class="sw-ghost-title">Add Server</span>
                    <span class="sw-ghost-sub">Pin IP &amp; assign launch instance</span>
                  </span>
                </button>
              </Show>
            </div>
          </div>
        </div>

        {/* Bottom Ambient Horizon Glow Cue -> News Deck */}
        <button
          type="button"
          class="home-edge-cue home-edge-cue--bottom"
          onClick={() => scrollToSection("news")}
          aria-label="Scroll down to Minecraft News"
        >
          <span class="home-edge-cue-inner">
            <span class="home-edge-cue-label">Minecraft News</span>
            <span class="home-edge-cue-chevron"><IconChevronDown /></span>
          </span>
        </button>
      </section>

      {/* ═══ STAGE 2: EXACT-FIT 16:10 FULL-VIEWPORT NEWS DECK ═══ */}
      <section
        class="home-news-stage"
        classList={{
          "has-bottom-pag": paginationPosition() === "bottom" && totalNewsPages() > 1,
        }}
      >
        {/* Top Ambient Horizon Glow Cue -> Launch Stage */}
        <button
          type="button"
          class="home-edge-cue home-edge-cue--top"
          onClick={() => scrollToSection("stage")}
          aria-label="Scroll back up to Launch Stage"
        >
          <span class="home-edge-cue-inner">
            <span class="home-edge-cue-chevron"><IconChevronUp /></span>
            <span class="home-edge-cue-label">Launch Stage</span>
          </span>
        </button>

        <div class="home-container home-lower">
          <div class="home-section-head">
            <div class="home-section-title">
              <IconGlobe />
              <span>Minecraft: Java Edition News</span>
            </div>

            <div class="segmented home-news-filters">
              <button
                type="button"
                class={`seg-btn ${newsFilter() === "all" ? "active" : ""}`}
                onClick={() => setNewsFilter("all")}
              >
                All Feeds
              </button>
              <button
                type="button"
                class={`seg-btn ${newsFilter() === "releases" ? "active" : ""}`}
                onClick={() => setNewsFilter("releases")}
              >
                Releases
              </button>
              <button
                type="button"
                class={`seg-btn ${newsFilter() === "snapshots" ? "active" : ""}`}
                onClick={() => setNewsFilter("snapshots")}
              >
                Snapshots
              </button>
              <button
                type="button"
                class={`seg-btn ${newsFilter() === "articles" ? "active" : ""}`}
                onClick={() => setNewsFilter("articles")}
              >
                Articles
              </button>
            </div>
          </div>

          <div class="home-news-body" ref={newsBodyEl}>
            <Show
              when={news() && news()!.length > 0}
              fallback={
                <div class="news-loading-plate">
                  Loading news...
                </div>
              }
            >
              <div
                class="news-grid"
                style={{ "--news-cols": String(newsGridLayout().cols) }}
              >
                <For each={visibleNews()}>
                  {(article) => {
                    const category = getNewsCategory(article);
                    return (
                      <article class="news-card" onClick={() => openArticle(article)}>
                        <img
                          class="news-card-img"
                          src={article.image_url}
                          alt=""
                          draggable={false}
                        />
                        <div class="news-overlay">
                          <span class={`news-tag ${category.tagClass}`}>
                            {category.label}
                          </span>
                          <div class="news-overlay-bottom">
                            <div class="news-title">{article.title}</div>
                            <Show when={formatArticleDate(article.date)}>
                              <div class="news-date">{formatArticleDate(article.date)}</div>
                            </Show>
                          </div>
                        </div>
                      </article>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        </div>
      </section>
      </div>

      {/* News Detail Modal */}
      <Show when={selectedArticle()}>
        <div class="news-modal-overlay" onClick={() => setSelectedArticle(null)}>
          <div class="news-modal" onClick={(e) => e.stopPropagation()}>
            <Show
              when={selectedArticle()!.image_url}
              fallback={
                <div style="display:flex;align-items:center;padding:12px 14px 0">
                  <span class={`news-card-tag ${getNewsCategory(selectedArticle()!).tagClass}`} style="position:static">
                    {getNewsCategory(selectedArticle()!).label}
                  </span>
                </div>
              }
            >
              <div class="news-modal-hero">
                <div
                  class="news-modal-hero-bg"
                  style={`background-image:url(${selectedArticle()!.image_url})`}
                />
                <img
                  class="news-modal-hero-img"
                  src={selectedArticle()!.image_url}
                  alt=""
                  draggable={false}
                />
                <span class={`news-card-tag ${getNewsCategory(selectedArticle()!).tagClass}`}>
                  {getNewsCategory(selectedArticle()!).label}
                </span>
              </div>
            </Show>

            <div class="news-modal-header">
              <h2 class="news-modal-title">{selectedArticle()!.title}</h2>
              <Show when={formatArticleDate(selectedArticle()!.date)}>
                <div class="news-modal-badges">
                  <span class="news-card-date">
                    {formatArticleDate(selectedArticle()!.date)}
                  </span>
                </div>
              </Show>
            </div>

            <div class="news-modal-body" onClick={handleModalClick}>
              <Show
                when={selectedArticle()!.body}
                fallback={
                  <p>{selectedArticle()!.excerpt || "Read the full article on minecraft.net."}</p>
                }
              >
                <div
                  innerHTML={
                    articleBody() ||
                    (loadingArticle()
                      ? "<p style='color:var(--muted)'>Loading article...</p>"
                      : "<p style='color:var(--muted)'>No content available.</p>")
                  }
                />
              </Show>
            </div>

            <div class="news-modal-footer">
              <Show when={selectedArticle()!.url} fallback={<div />}>
                <button
                  type="button"
                  class="btn btn--subtle btn--sm"
                  onClick={() => openUrl(selectedArticle()!.url)}
                >
                  <IconExternalLink />
                  <span>Read on minecraft.net</span>
                </button>
              </Show>
              <button
                type="button"
                class="btn btn--primary btn--sm"
                onClick={() => setSelectedArticle(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
};

export default Home;
