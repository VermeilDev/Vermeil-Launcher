// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createEffect, createMemo, createResource, untrack, on, For, Show, onMount, onCleanup } from "solid-js";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { setActiveScreen, instances, activeInstanceId, setActiveInstanceId, refetchInstances, refreshPinnedInstanceIds, pinnedInstanceIds, togglePinInstance, initialInstanceTab, setInitialInstanceTab, gameRunning, setGameRunning, clearGameLogs, trackDownload, completeDownload, failDownload, startBulkBatch, endBulkBatch, showToast, gameLogsFor, setDockHidden, setDockPagination, logsPoppedOut, ensureAccountOrPrompt, downloads, launchingInstanceId, setLaunchingInstanceId, runningInstanceId, currentThemeLogo } from "../App";
import { reportDependencyIssues, DependencyIssue } from "../components/DependencyIssuesModal";
import { contentVersion } from "../lib/contentVersion";
import { loaderLabel, loaderBadgeClass, loaderBannerColor } from "../lib/loader";
import Dropdown, { DropdownOption } from "../components/Dropdown";
import ModInspector, { InspectedContent } from "../components/ModInspector";
import ChangeLoaderModal, { openChangeLoaderModal } from "../modals/ChangeLoaderModal";
import { formatDownloads, formatSize, formatDate, formatPlaytime } from "../lib/format";
import { searchMods, installModToInstance, installCfModToInstance, listInstanceFiles, listInstanceWorlds, openInstanceFolder, deleteInstance, renameInstance, updateInstanceOptions, toggleModInInstance, removeModFromInstance, removeModsFromInstance, checkModUpdates, applyModUpdate, ModUpdate, CompanionBuild, getInstanceCompanionBuilds, reinstallInstanceCompanion, cloneInstance, getSettings, setInstanceIcon, clearInstanceIcon, searchCurseforge, getPresetJvmArgs, getKnownPresetArgs, getSystemMemory, getEffectiveMemory, EffectiveMemory, ModHit, FileEntry, WorldEntry, closeLogsWindow, syncInstanceMods, setInstanceCompanionEnabled, getInstance, exportShareCode, getModVersions, getCfModFiles, launchInstance, stopInstance, getGameVersions } from "../ipc/commands";
import { IconArrowLeft, IconArrowRight, IconBolt, IconClock, IconGlobe, IconTrash, IconTrash2, IconArrowUp, IconArrowDown, IconSearch, IconModrinth, IconCurseForge, IconSettings, IconCube, IconWand, IconShirt, IconX, IconCheck, IconAlertTriangle, IconFolderOpen, IconLayers, IconImage, IconDownload, IconHeart, IconShare2, IconPin, IconPackage, IconPlay, IconPlus, IconFileText, IconCpu, IconCoffee, IconSliders, IconChevronRight, IconRefresh, IconReload, IconShuffle } from "../components/Icons";
import SelectionDock from "../components/SelectionDock";
import TactileSwitch from "../components/TactileSwitch";
import { enqueueInstallTask, isTaskQueuedOrActive, isTaskActive, isTaskQueued } from "../services/modpackQueue";
import { favoriteList, isFavorite, toggleFavoriteItem, FavoriteItem } from "../services/favorites";

import { resolveAssetUrl } from "../lib/assets";

const SORT_OPTIONS = [
  { value: "relevance", label: "Relevance" },
  { value: "downloads", label: "Downloads" },
  { value: "follows", label: "Follows" },
  { value: "newest", label: "Newest" },
  { value: "updated", label: "Updated" },
];
/**
 * Column-aware page size for the server-paged Browse grid — see
 * `lib/gridPageSize.ts`.
 */
type InstanceTab = "content" | "files" | "worlds" | "logs" | "settings";

/**
 * Resolve the best icon URL for a mod entry / installed item.
 *
 * Prefers `local_icon_path` when set (a disk path or cached URL — works offline,
 * no CDN re-hit). Falls back to the remote `icon_url` for items that haven't been
 * re-cached yet. Returns `undefined` if neither is available so the caller can
 * render its own fallback glyph.
 */
function resolveIconUrl(item: { local_icon_path?: string | null; icon_url?: string | null }): string | undefined {
  return resolveAssetUrl(item.local_icon_path) || (item.icon_url ? item.icon_url : undefined);
}

const CODE_LOADERS = new Set(["fabric", "forge", "neoforge", "quilt", "rift", "liteloader", "risugami", "modloader"]);

/**
 * Detect the target install category for a search hit when browsing with the
 * "all" filter active. Checks the explicit `project_type` returned by Modrinth
 * / CurseForge, falling back to category keywords in the hit's metadata.
 *
 * Modrinth assigns `project_type: "mod"` to datapacks. On Vanilla instances
 * (or for projects lacking code loader tags), items tagged with "datapack"
 * are classified as "datapack" so they render with the correct badge and install
 * into the world's datapack directory instead of failing as jar mods.
 */
function detectCategory(mod: ModHit, currentLoader?: string): "mod" | "resourcepack" | "shader" | "datapack" {
  if (mod.project_type === "resourcepack" || mod.project_type === "shader" || mod.project_type === "datapack") {
    return mod.project_type;
  }
  const cats = mod.categories || [];
  if (cats.some(c => c.toLowerCase().includes("shader"))) return "shader";
  if (cats.some(c => c.toLowerCase().includes("resource") || c.toLowerCase().includes("texture"))) return "resourcepack";
  if (cats.some(c => c.toLowerCase().includes("data") || c.toLowerCase().includes("datapack"))) {
    const loader = currentLoader?.toLowerCase();
    if (!loader || loader === "vanilla" || !cats.some(c => CODE_LOADERS.has(c.toLowerCase()))) {
      return "datapack";
    }
  }
  return "mod";
}

function resolveItemCategory(
  item: any,
  currentLoader?: string,
  filter?: "all" | "mod" | "resourcepack" | "shader" | "datapack"
): "mod" | "resourcepack" | "shader" | "datapack" {
  if (!item) return filter && filter !== "all" ? filter : "mod";

  const rawCat = (item.category || "").toLowerCase();
  if (rawCat === "resourcepack" || rawCat === "shader" || rawCat === "datapack") {
    return rawCat;
  }

  const loaders = (item.loaders as string[] | undefined) || [];
  if (loaders.some((l) => l.toLowerCase() === "datapack")) {
    const ldr = currentLoader?.toLowerCase();
    if (!ldr || ldr === "vanilla" || loaders.length === 1 || !loaders.some((l) => CODE_LOADERS.has(l.toLowerCase()))) {
      return "datapack";
    }
  }

  if (filter && filter !== "all") {
    return filter;
  }

  if ("categories" in item) {
    return detectCategory(item as ModHit, currentLoader);
  }

  const ptype = (item.project_type || "").toLowerCase();
  if (ptype === "resourcepack" || ptype === "shader" || ptype === "datapack") {
    return ptype;
  }

  return rawCat === "mod" ? "mod" : detectCategory(item as ModHit, currentLoader);
}

function categoryLabel(cat: string): string {
  switch (cat) {
    case "resourcepack": return "Resource Pack";
    case "shader": return "Shader";
    case "datapack": return "Datapack";
    default: return "Mod";
  }
}

/**
 * Test whether a mod search hit claims compatibility with the target instance.
 *
 * For resource packs, shaders, and datapacks, only Minecraft version compatibility applies.
 * For mods, loader compatibility is also validated.
 */
function checkModCompatibility(
  mod: ModHit,
  gameVersion: string,
  loader: string,
  category: string
): boolean {
  if (!mod.versions || mod.versions.length === 0) {
    // No version metadata available; let backend decide
    return true;
  }

  const stripPre = (s: string) => s.split(/-pre|-rc|-experimental|-snapshot|-beta|-alpha/)[0];
  const targetBase = stripPre(gameVersion);

  const matchesGameVersion = mod.versions.some(v => v === gameVersion || stripPre(v) === targetBase);
  if (!matchesGameVersion) {
    return false;
  }

  const knownLoaders = ["fabric", "forge", "neoforge", "quilt"];
  const cats = (mod.categories || []).map(c => c.toLowerCase());
  const hasCodeLoaders = cats.some(c => knownLoaders.includes(c));

  if (category === "datapack") {
    if (hasCodeLoaders && !cats.includes("datapack") && !cats.includes("vanilla")) {
      return false;
    }
  } else if (category === "mod") {
    if (loader === "vanilla") {
      if (hasCodeLoaders && !cats.includes("datapack") && !cats.includes("vanilla")) {
        return false;
      }
    } else if (loader) {
      const modLoaders = cats.filter(c => knownLoaders.includes(c));
      if (modLoaders.length > 0) {
        const targetLoader = loader.toLowerCase();
        if (targetLoader === "quilt" && (modLoaders.includes("quilt") || modLoaders.includes("fabric"))) {
          return true;
        }
        if (!modLoaders.includes(targetLoader)) {
          return false;
        }
      }
    }
  }

  return true;
}

function formatLastPlayed(iso: string | null | undefined): string {
  if (!iso) return "Never played";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Recently";
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  if (diffMs < 0) return "Just now";
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  if (diffHours < 1) return "Just now";
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays}d ago`;
  return formatDate(iso) || d.toLocaleDateString();
}


function isInstalledModCompatible(mod: any, instanceLoaderType?: string): boolean {
  if (!instanceLoaderType) return true;
  const cat = resolveItemCategory(mod, instanceLoaderType);
  if (cat !== "mod") return true;
  const loaders = mod.loaders as string[] | undefined;
  if (!loaders || loaders.length === 0) return true;
  if (loaders.some((l) => l.toLowerCase() === "datapack")) return true;
  if (instanceLoaderType.toLowerCase() === "vanilla") return false;
  const target = instanceLoaderType.toLowerCase();
  if (target === "quilt") {
    return loaders.some((l) => {
      const lower = l.toLowerCase();
      return lower === "quilt" || lower === "fabric";
    });
  }
  return loaders.some((l) => l.toLowerCase() === target);
}

function getInstalledModDisplayLoader(mod: any, instanceLoaderType?: string): string {
  const cat = resolveItemCategory(mod, instanceLoaderType);
  if (cat === "datapack") return "datapack";
  const loaders = mod.loaders as string[] | undefined;
  if (loaders && loaders.length > 0) {
    if (instanceLoaderType) {
      const target = instanceLoaderType.toLowerCase();
      const match = loaders.find((l) => l.toLowerCase() === target);
      if (match) return match;
      if (target === "quilt" && loaders.some((l) => l.toLowerCase() === "fabric")) {
        return "fabric";
      }
    }
    return loaders[0];
  }
  return instanceLoaderType || "mod";
}

const InstanceMods: Component = () => {
  const [mainTab, setMainTab] = createSignal<InstanceTab>(initialInstanceTab() as InstanceTab || "content");
  const [exportingShare, setExportingShare] = createSignal(false);
  const [shareCopied, setShareCopied] = createSignal(false);
  let shareCopiedTimer: number | undefined;
  onCleanup(() => {
    if (shareCopiedTimer !== undefined) window.clearTimeout(shareCopiedTimer);
  });

  const instance = () => {
    const list = instances();
    const id = activeInstanceId();
    if (!list || !id) return list?.[0] || null;
    return list.find(i => i.id === id) || list[0] || null;
  };

  // Full instance detail (with mods array). The global instances() resource
  // now returns InstanceSummary (mod_count only) to keep IPC lean. This
  // separate fetch loads the complete mod list for the active instance only.
  const [instanceDetail, { refetch: refetchDetail }] = createResource(
    () => activeInstanceId() || instance()?.id || null,
    async (id) => {
      if (!id) return null;
      try { return await getInstance(id); } catch { return null; }
    },
  );
  /** Shorthand: mods from the full detail, or empty array. */
  const instanceMods = () => instanceDetail()?.mods || [];

  const [settings] = createResource(getSettings);

  // When the instance summary's mod count changes, automatically refresh detail
  createEffect(() => {
    const inst = instance();
    if (inst) {
      void inst.mod_count;
      untrack(() => refetchDetail());
    }
  });

  let prevInstalling = false;
  createEffect(() => {
    const installing = isCurrentInstanceInstalling();
    if (prevInstalling && !installing) {
      refetchDetail();
      refetchInstances();
    }
    prevInstalling = installing;
  });

  const isCurrentInstanceInstalling = () => {
    const id = activeInstanceId() || instance()?.id;
    if (!id) return false;
    return downloads().some(
      (d) =>
        d.status === "downloading" &&
        (d.instanceId
          ? d.instanceId === id
          : (d.category === "instance" || d.category === "modpack") &&
            d.name === instances()?.find((i) => i.id === id)?.name)
    );
  };

  const isGameRunningThis = () => gameRunning() && runningInstanceId() === instance()?.id;
  const isLaunchingThis = () => launchingInstanceId() === instance()?.id;

  const handlePlayOrStop = async () => {
    const inst = instance();
    if (!inst) return;
    if (isLaunchingThis()) {
      try {
        await stopInstance();
      } catch (err) {
        showToast({ title: "Stop failed", message: String(err), type: "error" });
      }
      return;
    }
    if (launchingInstanceId()) {
      showToast({ title: "Launching in progress", message: "Another instance is currently launching. Please wait a moment.", type: "info" });
      return;
    }
    if (isGameRunningThis()) {
      try {
        await stopInstance();
        setGameRunning(false);
      } catch (err) {
        showToast({ title: "Stop failed", message: String(err), type: "error" });
      }
      return;
    }
    if (!await ensureAccountOrPrompt()) return;
    if (isCurrentInstanceInstalling()) {
      showToast({ title: "Installing", message: "Please wait for installation to finish", type: "info" });
      return;
    }
    if (gameRunning()) {
      showToast({ title: "Game already running", message: "Another game instance is currently active. Please close it first.", type: "info" });
      return;
    }
    setActiveInstanceId(inst.id);
    setLaunchingInstanceId(inst.id);
    setGameRunning(true);
    setMainTab("logs");
    setInitialInstanceTab("logs");
    clearGameLogs(inst.id);
    try {
      await launchInstance(inst.id);
    } catch (err) {
      setGameRunning(false);
      const msg = String(err);
      if (!msg.toLowerCase().includes("cancelled")) {
        showToast({ title: "Launch failed", message: msg, type: "error" });
      }
    } finally {
      setLaunchingInstanceId(null);
    }
  };

  const handlePlayWorld = async (world: WorldEntry) => {
    const inst = instance();
    if (!inst) return;
    if (isLaunchingThis()) {
      try {
        await stopInstance();
      } catch (err) {
        showToast({ title: "Stop failed", message: String(err), type: "error" });
      }
      return;
    }
    if (launchingInstanceId()) {
      showToast({ title: "Launching in progress", message: "Another instance is currently launching. Please wait a moment.", type: "info" });
      return;
    }
    if (isGameRunningThis()) {
      showToast({ title: "Game already running", message: "This game instance is already active.", type: "info" });
      return;
    }
    if (gameRunning()) {
      showToast({ title: "Game already running", message: "Another game instance is currently active. Please close it first.", type: "info" });
      return;
    }
    if (!await ensureAccountOrPrompt()) return;
    if (isCurrentInstanceInstalling()) {
      showToast({ title: "Installing", message: "Please wait for installation to finish", type: "info" });
      return;
    }
    const isModern = (() => {
      const gv = inst.game_version;
      if (!gv) return true;
      const match = gv.match(/^(\d+)\.(\d+)/);
      if (!match) return true;
      const major = parseInt(match[1], 10);
      const minor = parseInt(match[2], 10);
      return major > 1 || (major === 1 && minor >= 20);
    })();
    if (!isModern) {
      showToast({
        title: "Direct Join: MC 1.20+ Required",
        message: `MC ${inst.game_version} doesn't support direct quick-play. Opening to title screen.`,
        type: "info",
      });
    } else {
      showToast({
        title: "Resuming World",
        message: `Launching into ${world.name}...`,
        type: "info",
      });
    }
    setActiveInstanceId(inst.id);
    setLaunchingInstanceId(inst.id);
    setGameRunning(true);
    setMainTab("logs");
    setInitialInstanceTab("logs");
    clearGameLogs(inst.id);
    try {
      await launchInstance(inst.id, world.folder_name);
    } catch (err) {
      setGameRunning(false);
      const msg = String(err);
      if (!msg.toLowerCase().includes("cancelled")) {
        showToast({ title: "Launch failed", message: msg, type: "error" });
      }
    } finally {
      setLaunchingInstanceId(null);
    }
  };


  // Per-instance memory. Adaptive by default (services/memory.rs); an instance
  // can opt out via `java.adaptive_override` and set RAM manually. `effectiveMemory`
  // holds the resolved value + formula breakdown for the read-only display; the
  // adaptive cap lives in Settings → Resources. Refreshed on tab/instance change
  // and after mod install/remove.
  const [systemMemoryMb] = createResource(getSystemMemory);
  const [effectiveMemory, setEffectiveMemory] = createSignal<EffectiveMemory | null>(null);
  const refreshAdaptive = async () => {
    const id = activeInstanceId();
    if (!id) return;
    try {
      setEffectiveMemory(await getEffectiveMemory(id));
    } catch {
      // Best-effort — leave the previous value.
    }
  };

  // Manual-memory slider state (used when an instance turns adaptive off).
  // The draft mirrors the slider while dragging so the GB label updates
  // instantly; the actual save is debounced to avoid instance.json write races.
  const manualMax = (): number => Math.max((systemMemoryMb() || 16384) - 2048, 4096);
  // Recommended-RAM guidance shown under the manual slider, by allocation tier.
  const memoryHint = (mb: number): { text: string; color: string } => {
    if (mb <= 1024) return { text: "Very low — may struggle with vanilla", color: "var(--danger)" };
    if (mb <= 2048) return { text: "Minimum for vanilla Minecraft", color: "var(--muted)" };
    if (mb <= 4096) return { text: "Good for vanilla and light modpacks", color: "var(--success)" };
    if (mb <= 6144) return { text: "Recommended for most modpacks", color: "var(--success)" };
    if (mb <= 8192) return { text: "Good for large modpacks (100+ mods)", color: "var(--success)" };
    if (mb <= 12288) return { text: "High — only needed for heavy modpacks", color: "var(--warn)" };
    return { text: "Very high — may cause GC stuttering", color: "var(--danger)" };
  };
  // Breakdown rows in GB. Two decimals (trailing zeros trimmed) so the rows
  // visibly sum to the pack total — every contribution is 256 MB-aligned, so
  // this is precise enough to verify the arithmetic at a glance.
  const formatMemGb = (mb: number): string =>
    `${(mb / 1024).toFixed(2).replace(/\.?0+$/, "")} GB`;
  const formatBreakdownGb = (mb: number): string =>
    `${(mb / 1024).toFixed(2)} GB`;
  const getBreakdownCategory = (label: string): { tag: string; cls: string } => {
    const l = label.toLowerCase();
    if (l.includes("base")) return { tag: "BASE", cls: "base" };
    if (l.includes("runtime") || l.includes("fabric") || l.includes("forge") || l.includes("loader")) return { tag: "LOADER", cls: "loader" };
    if (l.includes("mod")) return { tag: "MODS", cls: "mods" };
    if (l.includes("shader") || l.includes("iris") || l.includes("optifine")) return { tag: "SHADERS", cls: "shaders" };
    if (l.includes("resource") || l.includes("pack")) return { tag: "ASSETS", cls: "assets" };
    return { tag: "SYS", cls: "base" };
  };
  const [memoryDraft, setMemoryDraft] = createSignal<number | null>(null);
  const memoryValue = (): number => memoryDraft() ?? instance()?.java?.memory_max_mb ?? 4096;
  createEffect(() => {
    const inst = instance();
    const draft = memoryDraft();
    if (inst && draft !== null && inst.java.memory_max_mb === draft) setMemoryDraft(null);
  });
  let memorySaveTimer: number | undefined;
  const commitMemory = (instanceId: string, mb: number) => {
    if (memorySaveTimer !== undefined) clearTimeout(memorySaveTimer);
    memorySaveTimer = window.setTimeout(() => {
      memorySaveTimer = undefined;
      updateInstanceOptions(instanceId, { memoryMaxMb: mb })
        .then(() => refetchInstances())
        .catch((err) => showToast({ title: "Failed to save memory", message: String(err), type: "error" }));
    }, 200);
  };
  // Flip adaptive on/off for this instance. Optimistic: the toggle moves
  // immediately. The write lands in the background; on failure we refetch to
  // revert the visual to the real state.
  const [adaptiveOptimistic, setAdaptiveOptimistic] = createSignal<boolean | null>(null);
  // Resolved adaptive state: optimistic override beats the instance resource.
  const isAdaptive = (): boolean => {
    const opt = adaptiveOptimistic();
    if (opt !== null) return opt;
    return !instance()?.java?.adaptive_override;
  };
  // Clear the optimistic flag once the resource catches up.
  createEffect(() => {
    const inst = instance();
    const opt = adaptiveOptimistic();
    if (inst && opt !== null && (!inst.java.adaptive_override) === opt) setAdaptiveOptimistic(null);
  });

  // A write is in flight. Clicks are ignored until it settles so two
  // read-modify-write calls on the same instance.json can't land out of order
  // and leave the stored value disagreeing with what the toggle shows.
  // ponytail: ignoring the click is the cheap guard. Ceiling — a click inside
  // the (short) write window is dropped rather than queued. Upgrade path if
  // that ever annoys: remember the desired final state and re-issue one write
  // when the in-flight one finishes (last-write-wins coalescing).
  const [adaptiveBusy, setAdaptiveBusy] = createSignal(false);

  const toggleAdaptive = async () => {
    const inst = instance();
    if (!inst || adaptiveBusy()) return;
    // Derive the next state from the *resolved* value, not the raw resource.
    // The resource lags the write, so reading it here made a second click
    // recompute the same direction and re-apply the same value.
    const turningOff = isAdaptive(); // automatic currently on → going manual
    const seed = turningOff ? (effectiveMemory()?.value_mb ?? inst.java.memory_max_mb) : undefined;
    // Optimistic: flip the toggle instantly. When going manual, seed the slider
    // draft in the same tick — the slider renders immediately, and without the
    // draft it would show the stale stored value and then jump once the write
    // lands (the seed exists precisely to avoid a stale starting point).
    setAdaptiveBusy(true);
    setAdaptiveOptimistic(!turningOff);
    if (seed) setMemoryDraft(seed);
    try {
      await updateInstanceOptions(inst.id, { adaptiveOverride: turningOff, ...(seed ? { memoryMaxMb: seed } : {}) });
      await refetchInstances();
      await refreshAdaptive();
    } catch (e) {
      showToast({ title: "Failed to change memory mode", message: String(e), type: "error" });
      // Revert both optimistic values and pull the real state back.
      setAdaptiveOptimistic(null);
      setMemoryDraft(null);
      await refetchInstances();
    } finally {
      setAdaptiveBusy(false);
    }
  };


  // React to external tab change requests (e.g., from Home settings button)
  createEffect(() => {
    const tab = initialInstanceTab();
    if (tab) setMainTab(tab as InstanceTab);
  });

  // Keep the local "installed" cache in sync with the actual mods list.
  // Without this, bulk-delete or single-remove would leave Browse-tab
  // "Installed" badges stale until the page is reloaded.
  createEffect(() => {
    const mods = instanceMods();
    const ids = new Set<string>(mods.map((m: any) => m.project_id).filter(Boolean));
    setLocalInstalled(ids);
  });

  const [contentTab, setContentTab] = createSignal<"installed" | "browse" | "favorites">("installed");
  const [installedFilter, setInstalledFilter] = createSignal<"all" | "mod" | "resourcepack" | "shader" | "datapack" | "updates">("all");
  // Installed tab: search + sort. Sort defaults to newest-first because users
  // most often want to find what they just installed. The Vec<ModEntry> from
  // backend is in install order (push at end), so newest = reversed list.
  const [installedSearch, setInstalledSearch] = createSignal("");
  const [installedSort, setInstalledSort] = createSignal<"newest" | "oldest">("newest");

  // Favorites tab state
  const [favoritesFilter, setFavoritesFilter] = createSignal<"all" | "mod" | "resourcepack" | "shader" | "datapack">("all");
  const [favoritesSearch, setFavoritesSearch] = createSignal("");
  const [favoritesSort, setFavoritesSort] = createSignal<"newest" | "name">("newest");

  const instanceFavorites = createMemo(() => {
    const q = favoritesSearch().toLowerCase().trim();
    const filter = favoritesFilter();
    return favoriteList().filter((fav) => {
      if (fav.category === "modpack") return false;
      if (filter !== "all" && fav.category !== filter) return false;
      if (q) {
        const matchTitle = fav.title.toLowerCase().includes(q);
        const matchAuthor = fav.author ? fav.author.toLowerCase().includes(q) : false;
        const matchDesc = fav.description.toLowerCase().includes(q);
        if (!matchTitle && !matchAuthor && !matchDesc) return false;
      }
      return true;
    }).sort((a, b) => {
      if (favoritesSort() === "name") {
        return a.title.localeCompare(b.title);
      }
      return new Date(b.date_added).getTime() - new Date(a.date_added).getTime();
    });
  });

  const checkFavCompatibility = (fav: FavoriteItem): { compatible: boolean; reason?: string } => {
    const inst = instance();
    if (!inst) return { compatible: true };
    const loader = (inst.loader?.type || "vanilla").toLowerCase();
    const gameVer = inst.game_version || "";

    if (fav.category === "mod") {
      if (loader === "vanilla") {
        return { compatible: false, reason: "Vanilla cannot run mods" };
      }
      if (fav.loaders && fav.loaders.length > 0) {
        const hasLoader = fav.loaders.some((l) => {
          const lower = l.toLowerCase();
          if (loader === "quilt") return lower === "quilt" || lower === "fabric";
          return lower === loader;
        });
        if (!hasLoader) {
          return { compatible: false, reason: `Requires ${fav.loaders.join(", ")}` };
        }
      }
    } else if (fav.category === "shader" && loader === "vanilla") {
      return { compatible: false, reason: "Requires Iris or OptiFine" };
    }

    if (gameVer && fav.versions && fav.versions.length > 0) {
      const stripPre = (s: string) => s.split(/-pre|-rc|-experimental|-snapshot|-beta|-alpha/)[0];
      const targetBase = stripPre(gameVer);
      const matchesVer = fav.versions.some(v => v === gameVer || stripPre(v) === targetBase);
      if (!matchesVer) {
        return { compatible: false, reason: `Version mismatch (${gameVer})` };
      }
    }

    return { compatible: true };
  };

  const favToModHit = (fav: FavoriteItem): ModHit => ({
    project_id: fav.project_id,
    slug: fav.slug,
    title: fav.title,
    description: fav.description,
    author: fav.author || "",
    icon_url: fav.icon_url || null,
    categories: fav.loaders,
    versions: fav.versions,
    downloads: 0,
    follows: 0,
    date_modified: fav.date_added,
    project_type: fav.category,
    category: fav.category as any,
    client_side: "optional",
    server_side: "optional",
  } as any);

  const handleInstallFavorite = (fav: FavoriteItem) => {
    handleCardInstall(favToModHit(fav));
  };

  const handleFavoriteCardClick = (fav: FavoriteItem) => {
    setSelectedInspectKey(`fav:${fav.id}`);
  };
  // Installed content renders its full filtered list (client-side, scrollable) —
  // no pagination or page-size control. The canonical `.card-grid` handles reflow.

  // Map of project_id → ModUpdate. Populated by `checkModUpdates` whenever the
  // Installed tab is opened so each card can render an "Update" pill without
  // a per-card network round-trip.
  const [modUpdates, setModUpdates] = createSignal<Map<string, ModUpdate>>(new Map());
  const [checkingUpdates, setCheckingUpdates] = createSignal(false);
  const [companionBuilds, setCompanionBuilds] = createSignal<CompanionBuild[]>([]);
  const [companionUpdating, setCompanionUpdating] = createSignal(false);
  const [changelogTrigger, setChangelogTrigger] = createSignal(0);

  const compareDottedVersions = (a: string, b: string): number => {
    const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
    const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  };

  const activeCompanionBuild = createMemo(() => companionBuilds().find((b) => b.is_active) ?? null);
  const effectiveCompanionVersion = createMemo<string | null>(() => {
    const inst = instance();
    return (
      activeCompanionBuild()?.version ||
      (instanceDetail() as any)?.companion_version ||
      inst?.companion_version ||
      null
    );
  });
  const companionUpdate = createMemo<CompanionBuild | null>(() => {
    const inst = instance();
    if (!inst || !(inst as any).ingame_cape_supported) return null;
    const latest = companionBuilds()[0];
    if (!latest || latest.is_active) return null;
    const cur = effectiveCompanionVersion();
    if (!cur) return latest;
    return compareDottedVersions(latest.version, cur) > 0 ? latest : null;
  });
  const totalUpdateCount = createMemo(() => modUpdates().size + (companionUpdate() ? 1 : 0));

  const refreshCompanionBuilds = async (forceRefresh = false): Promise<CompanionBuild[]> => {
    const inst = instance();
    if (!inst || !(inst as any).ingame_cape_supported) {
      setCompanionBuilds([]);
      return [];
    }
    try {
      const list = await getInstanceCompanionBuilds(inst.id, forceRefresh);
      setCompanionBuilds(list);
      return list;
    } catch {
      return companionBuilds();
    }
  };

  const handleUpdateCompanion = async (silent = false) => {
    const inst = instance();
    const target = companionUpdate();
    if (!inst || !target || companionUpdating()) return;
    setCompanionUpdating(true);
    const dlId = trackDownload("Vermeil Companion Mod", "mod", {
      iconUrl: "/logo.png",
      loader: inst.loader.type,
      gameVersion: inst.game_version,
      author: "Vermeil",
      versionNumber: target.version,
    });
    try {
      const ver = await reinstallInstanceCompanion(inst.id, target.file);
      completeDownload(dlId, "Vermeil Companion Mod", ver, {
        iconUrl: "/logo.png",
        loader: inst.loader.type,
        gameVersion: inst.game_version,
        author: "Vermeil",
      });
      await refetchInstances();
      await refetchDetail();
      await refreshCompanionBuilds(false);
      if (!silent) {
        showToast({
          title: "Companion updated",
          message: `Updated Vermeil Companion to v${ver}.`,
          type: "success",
          autoCloseMs: 3000,
        });
      }
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? "Unknown error";
      failDownload(dlId, msg);
      showToast({
        title: "Companion update failed",
        message: msg,
        type: "error",
      });
    } finally {
      setCompanionUpdating(false);
    }
  };

  // Refresh the update map (mods + companion mod). Runs on:
  //  - Installed tab activation
  //  - After a successful update (so the row's pill goes away)
  //  - Manual user refresh button
  // The check is best-effort: network failures are logged but don't show a
  // toast because most users won't care that an update probe failed.
  const refreshUpdates = async (interactive = false) => {
    const inst = instance();
    if (!inst) return;
    const hasMods = inst.mod_count > 0;
    const hasComp = Boolean((inst as any).ingame_cape_supported);
    if (!hasMods && !hasComp) {
      setModUpdates(new Map());
      return;
    }
    setCheckingUpdates(true);
    try {
      const [map, builds] = await Promise.all([
        hasMods ? checkModUpdates(inst.id) : Promise.resolve({} as Record<string, ModUpdate>),
        hasComp ? refreshCompanionBuilds(interactive) : Promise.resolve([] as CompanionBuild[]),
      ]);
      setModUpdates(new Map(Object.entries(map)));
      if (interactive) {
        const latestComp = builds[0];
        const curCompVer =
          builds.find((b) => b.is_active)?.version ||
          inst.companion_version ||
          (instanceDetail() as any)?.companion_version;
        const compHasNew = Boolean(
          latestComp &&
            !latestComp.is_active &&
            (!curCompVer || compareDottedVersions(latestComp.version, curCompVer) > 0)
        );
        const count = Object.keys(map).length + (compHasNew ? 1 : 0);
        if (count > 0) {
          setInstalledPage(1);
        }
        showToast({
          title: count === 0 ? "Up to date" : `${count} update${count === 1 ? "" : "s"} available`,
          message:
            count === 0
              ? "Every installed item is on its latest compatible version."
              : "Click the green pill on a row to upgrade, or Update All.",
          type: count === 0 ? "info" : "success",
          autoCloseMs: 3500,
        });
      }
    } catch (e) {
      console.error("Update check failed:", e);
      if (interactive) {
        showToast({
          title: "Update check failed",
          message: typeof e === "string" ? e : (e as Error).message ?? "Unknown error",
          type: "error",
          autoCloseMs: 5000,
        });
      }
    } finally {
      setCheckingUpdates(false);
    }
  };
  const [browseFilter, setBrowseFilter] = createSignal<"all" | "mod" | "resourcepack" | "shader" | "datapack">("all");
  const [browseVersion, setBrowseVersion] = createSignal<string>("");

  const [gameVersionsList] = createResource(async () => {
    try {
      const s = await getSettings();
      return await getGameVersions(s.show_snapshots);
    } catch {
      return [];
    }
  });

  const browseVersionOptions = createMemo((): DropdownOption[] => {
    const inst = instance();
    const instVersion = inst?.game_version || "";
    const all = gameVersionsList() || [];

    const opts: DropdownOption[] = [];

    if (instVersion) {
      opts.push({
        value: "",
        label: `${instVersion} (Current)`,
        badge: "Current",
      });
    }

    opts.push({
      value: "any",
      label: "All Versions",
    });

    for (const v of all) {
      if (v.id === instVersion) continue;
      opts.push({
        value: v.id,
        label: v.id,
      });
    }

    return opts;
  });

  const handleBrowseVersionChange = (newVer: string) => {
    setBrowseVersion(newVer);
    setCurrentPage(1);
    clearTimeout(searchTimeout);
    doSearch(1);
  };
  const [searchQuery, setSearchQuery] = createSignal("");
  const [searchResults, setSearchResults] = createSignal<ModHit[]>([]);
  const [searching, setSearching] = createSignal(false);
  const displayBrowseResults = () => searchResults();
  const [totalHits, setTotalHits] = createSignal(0);
  const [currentPage, setCurrentPage] = createSignal(1);
  const [sortBy, setSortBy] = createSignal("relevance");
  // Browse and Installed are paged at a fixed 4 columns by 3 rows
  // (12 items per page) matching BrowseModpacks for consistency and visual unity.
  const PAGE_SIZE = 12;
  const [installedPage, setInstalledPage] = createSignal(1);
  const [favoritesPage, setFavoritesPage] = createSignal(1);
  const [modSource, setModSource] = createSignal<"modrinth" | "curseforge">("modrinth");
  /** Key of the item currently inspected in the live right-hand ModInspector. */
  const [selectedInspectKey, setSelectedInspectKey] = createSignal<string | null>(null);
  const [versionsTrigger, setVersionsTrigger] = createSignal(0);
  const [detailModSource, setDetailModSource] = createSignal<"modrinth" | "curseforge">("modrinth");

  interface IncompatiblePrompt {
    mod: ModHit;
    category: string;
    gameVersion: string;
    loader: string;
    latestVersionId?: string;
    latestVersionName?: string;
    supportedVersions: string[];
    resolvingVersion: boolean;
  }
  const [incompatiblePrompt, setIncompatiblePrompt] = createSignal<IncompatiblePrompt | null>(null);

  const [localInstalled, setLocalInstalled] = createSignal<Set<string>>(new Set());
  const [deleteConfirm, setDeleteConfirm] = createSignal(false);
  const [deleteCountdown, setDeleteCountdown] = createSignal(5);
  const [cloning, setCloning] = createSignal(false);
  // Batch delete / select mode in Installed tab (mirrors Library select mode)
  const [installedSelectMode, setInstalledSelectMode] = createSignal(false);
  const [selectedInstalled, setSelectedInstalled] = createSignal<Set<string>>(new Set());
  const [isDeletingInstalled, setIsDeletingInstalled] = createSignal(false);
  let installedDragActive = false;
  let installedDragTarget = true;
  let installedDragConsumedClick = false;

  // Bulk select state
  const [selectMode, setSelectMode] = createSignal(false);
  const [selectedItems, setSelectedItems] = createSignal<Map<string, { mod: ModHit; category: string }>>(new Map());
  const [bulkInstalling, setBulkInstalling] = createSignal(false);
  let browseDragActive = false;
  let browseDragTarget = true;
  let browseDragConsumedClick = false;

  const setInstalledSelectedState = (modId: string, shouldSelect: boolean) => {
    const current = selectedInstalled();
    if (current.has(modId) === shouldSelect) return;
    const next = new Set(current);
    if (shouldSelect) next.add(modId);
    else next.delete(modId);
    setSelectedInstalled(next);
  };

  const setBrowseSelectedState = (mod: ModHit, shouldSelect: boolean) => {
    if (isModInstalled(mod.project_id)) return;
    const current = selectedItems();
    if (current.has(mod.project_id) === shouldSelect) return;
    const next = new Map(current);
    if (shouldSelect) {
      const cat = resolveItemCategory(mod, instance()?.loader?.type, browseFilter());
      next.set(mod.project_id, { mod, category: cat });
    } else {
      next.delete(mod.project_id);
    }
    setSelectedItems(next);
  };

  {
    const endDragSelect = () => {
      installedDragActive = false;
      browseDragActive = false;
      window.setTimeout(() => {
        installedDragConsumedClick = false;
        browseDragConsumedClick = false;
      }, 0);
    };
    onMount(() => {
      window.addEventListener("mouseup", endDragSelect);
      window.addEventListener("blur", endDragSelect);
    });
    onCleanup(() => {
      window.removeEventListener("mouseup", endDragSelect);
      window.removeEventListener("blur", endDragSelect);
    });
  }

  // Quick instance switcher dropdown in context header
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  let switcherRef: HTMLDivElement | undefined;
  {
    const handleClickOutside = (e: MouseEvent) => {
      if (switcherOpen() && switcherRef && !switcherRef.contains(e.target as Node)) {
        setSwitcherOpen(false);
      }
    };
    onMount(() => document.addEventListener("mousedown", handleClickOutside));
    onCleanup(() => document.removeEventListener("mousedown", handleClickOutside));
  }

  // Escape exits multi-select mode in the Browse tab or dismisses compatibility prompt
  {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (incompatiblePrompt()) {
          setIncompatiblePrompt(null);
          return;
        }
        if (installedSelectMode()) {
          installedDragActive = false;
          setInstalledSelectMode(false);
          setSelectedInstalled(new Set<string>());
          return;
        }
        if (selectMode()) {
          browseDragActive = false;
          setSelectMode(false);
          setSelectedItems(new Map());
          return;
        }
      }
    };
    onMount(() => document.addEventListener("keydown", handleKey));
    onCleanup(() => document.removeEventListener("keydown", handleKey));
  }

  // Files tab state
  const [files, setFiles] = createSignal<FileEntry[]>([]);
  const [filePath, setFilePath] = createSignal<string | undefined>(undefined);
  const [fileSearch, setFileSearch] = createSignal("");

  const fileBreadcrumbs = createMemo(() => {
    const raw = filePath();
    if (!raw) return [];
    const parts = raw.split("/").filter(Boolean);
    return parts.map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join("/"),
    }));
  });

  const sortedFilteredFiles = createMemo(() => {
    const q = fileSearch().trim().toLowerCase();
    const list = files().filter((f) => !q || f.name.toLowerCase().includes(q));
    return [...list].sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
  });

  const fileCounts = createMemo(() => {
    const all = files();
    let folders = 0;
    let regular = 0;
    for (const f of all) {
      if (f.is_dir) folders++;
      else regular++;
    }
    return { folders, files: regular };
  });

  const fileExtLabel = (name: string) => {
    const dot = name.lastIndexOf(".");
    if (dot <= 0 || dot === name.length - 1) return "FILE";
    return name.slice(dot + 1).toUpperCase().slice(0, 6);
  };

  // Worlds tab state
  const [worlds, setWorlds] = createSignal<WorldEntry[]>([]);

  // Logs tab state. The actual log buffer lives at App level keyed by
  // instance ID (`gameLogs` map in App.tsx) so it persists across screen
  // navigation AND stays scoped to the right instance — viewing instance B's
  // Logs tab no longer shows instance A's output. Filters and search are
  // component-local since they're per-view UI state.
  const logs = () => gameLogsFor(activeInstanceId());
  const [logFilters, setLogFilters] = createSignal<Set<string>>(new Set(["all"]));
  /** Substring search across log lines. Empty string disables the filter. */
  const [logSearch, setLogSearch] = createSignal("");

  // Auto-scroll state for the Logs tab. True = follow new output (snap to
  // bottom on each new line). Flips to false when the user scrolls up to
  // read earlier output, and back to true when they return to the bottom.
  const [autoScrollLogs, setAutoScrollLogs] = createSignal(true);
  let viewerEl: HTMLDivElement | undefined;
  let isProgrammaticScroll = false;
  let programmaticScrollTimeout: number | undefined;
  let lastScrollTop = 0;

  const snapToBottom = () => {
    if (!viewerEl) return;
    isProgrammaticScroll = true;
    if (programmaticScrollTimeout !== undefined) {
      clearTimeout(programmaticScrollTimeout);
    }
    viewerEl.scrollTop = viewerEl.scrollHeight;
    lastScrollTop = viewerEl.scrollTop;
    programmaticScrollTimeout = window.setTimeout(() => {
      isProgrammaticScroll = false;
      if (viewerEl) lastScrollTop = viewerEl.scrollTop;
    }, 60);
  };

  const jumpToTop = () => {
    if (!viewerEl) return;
    setAutoScrollLogs(false);
    isProgrammaticScroll = true;
    if (programmaticScrollTimeout !== undefined) {
      clearTimeout(programmaticScrollTimeout);
    }
    viewerEl.scrollTo({ top: 0, behavior: "smooth" });
    programmaticScrollTimeout = window.setTimeout(() => {
      isProgrammaticScroll = false;
      if (viewerEl) lastScrollTop = viewerEl.scrollTop;
    }, 350);
  };

  const jumpToBottom = () => {
    if (!viewerEl) return;
    snapToBottom();
    setAutoScrollLogs(true);
  };

  const onViewerScroll = () => {
    if (!viewerEl || isProgrammaticScroll) return;
    const currentScrollTop = viewerEl.scrollTop;
    const distance = viewerEl.scrollHeight - currentScrollTop - viewerEl.clientHeight;

    if (distance <= 40) {
      // Reached or near the bottom -> lock auto-scroll
      setAutoScrollLogs(true);
    } else if (currentScrollTop < lastScrollTop - 2 && distance > 50) {
      // User explicitly scrolled UP away from bottom -> pause auto-scroll
      setAutoScrollLogs(false);
    }
    lastScrollTop = currentScrollTop;
  };

  const onViewerWheel = (e: WheelEvent) => {
    // Immediate response: rolling wheel UP pauses auto-scroll instantly so incoming lines don't fight user's intent
    if (e.deltaY < 0 && autoScrollLogs()) {
      setAutoScrollLogs(false);
    }
  };

  // Auto-scroll to bottom when new log lines arrive while following
  createEffect(() => {
    if (mainTab() !== "logs") return;
    const count = filteredLogs().length;
    if (count > 0 && autoScrollLogs() && viewerEl) {
      snapToBottom();
    }
  });

  onCleanup(() => {
    if (programmaticScrollTimeout !== undefined) {
      clearTimeout(programmaticScrollTimeout);
    }
  });

  // Hide the floating dock while on the instance screen so it doesn't cover
  // cards, controls, or log output. The dock still reveals on cursor-near-bottom.
  createEffect(() => {
    setDockHidden(true);
  });
  onCleanup(() => setDockHidden(false));

  // Dock pagination is set up after goToPage is defined (see below).
  onCleanup(() => setDockPagination(null));

  // Refresh the update map whenever the Installed tab is opened or the
  // instance's mod list actually changes. We only run while the tab is visible
  // to avoid surprise network calls in the background.
  //
  // The dependency is a primitive key, NOT `instance()`. Reading the instance
  // object directly made this effect re-run on every `refetchInstances()` —
  // including an enabled/disabled flip, which doesn't change the mod list at
  // all. That fired a full Modrinth + CurseForge probe for every installed mod
  // on each toggle click (rate-limit abuse), and the resulting `checkingUpdates`
  // flip resized the "Check updates" label, which shifted the whole search row.
  // A memo only notifies when its value actually differs, so a toggle is now a
  // no-op here. Count goes first so the "no mods" test is a leading-integer
  // check that can't be confused by an id containing a colon.
  //
  // MUST stay below `const instance` — createMemo evaluates its body eagerly on
  // creation (unlike createEffect, which is deferred), so declaring it earlier
  // hits the temporal dead zone on `instance` and throws during setup.
  const updateCheckKey = createMemo(() => {
    const inst = instance();
    const hasComp = Boolean((inst as any)?.ingame_cape_supported);
    return inst ? `${inst.mod_count}:${hasComp ? 1 : 0}:${inst.id}` : "";
  });
  createEffect(() => {
    const key = updateCheckKey();
    if (mainTab() !== "content" || contentTab() !== "installed") return;
    if (!key || key.startsWith("0:0:")) {
      setModUpdates(new Map());
      setCompanionBuilds([]);
      return;
    }
    // untrack: refreshUpdates reads `instance()` internally, which would
    // otherwise re-widen this effect's dependency back to the whole resource.
    untrack(() => refreshUpdates());
  });

  // Reconcile mods the user dropped into the instance's mods/ folder by hand
  // into the tracked list so they show up in the Installed tab. Runs whenever
  // the open instance changes; refetchInstances surfaces any newly-found mods.
  // (refetchInstances doesn't change activeInstanceId, so this can't loop.)
  createEffect(() => {
    const id = activeInstanceId();
    if (!id) return;
    syncInstanceMods(id).then(() => { refetchInstances(); refetchDetail(); }).catch(() => {});
  });

  // Java args editor. Displays the effective GC flags in an editable
  // textarea. If the user has custom `extra_args` saved, those are shown.
  // If `extra_args` is empty, we pre-fill with the current GC preset flags
  // (so the user sees what's being applied and can edit from there).
  // Whatever is in the editor at blur is what the backend uses at launch —
  // `extra_args` overrides the preset when non-empty.
  //
  // Preset stickiness fix: `extra_args` saved during a previous global GC
  // preset would otherwise pin the instance to those exact flags forever
  // (the launch path uses `extra_args` verbatim when non-empty, ignoring
  // the global preset). We resolve every known preset's flags up-front and
  // treat `extra_args` as "no override" when it matches *any* of them. That
  // way switching the global preset in Settings actually propagates: the
  // next time the user opens the editor, they see the new preset's flags,
  // and on blur we save empty `extra_args` so launches stay live too.
  const [extraArgsText, setExtraArgsText] = createSignal("");
  const [knownPresets, setKnownPresets] = createSignal<Record<string, string[]>>({});
  const [globalPreset, setGlobalPreset] = createSignal<string>("g1gc");
  // Bumped when the global GC preset changes (Settings fires the event after the
  // save lands). The args effect reads it so the editor re-derives even if this
  // screen was already mounted when the preset changed.
  const [gcTick, setGcTick] = createSignal(0);
  onMount(() => {
    const onGcChange = () => setGcTick((t) => t + 1);
    const onCompanionChanged = () => {
      void refetchDetail();
      void refreshCompanionBuilds(false);
    };
    window.addEventListener("vermeil-gc-preset-changed", onGcChange);
    window.addEventListener("vermeil-companion-changed", onCompanionChanged);
    onCleanup(() => {
      window.removeEventListener("vermeil-gc-preset-changed", onGcChange);
      window.removeEventListener("vermeil-companion-changed", onCompanionChanged);
    });
  });
  let gutterRef: HTMLDivElement | undefined;

  // Instance name editing in settings tab
  const [nameDraft, setNameDraft] = createSignal("");
  const [renaming, setRenaming] = createSignal(false);

  createEffect(() => {
    const inst = instance();
    if (inst) setNameDraft(inst.name);
  });

  const handleSaveName = async () => {
    const inst = instance();
    const trimmed = nameDraft().trim();
    if (!inst || !trimmed || trimmed === inst.name) return;
    setRenaming(true);
    try {
      await renameInstance(inst.id, trimmed);
      await refetchInstances();
      showToast({
        title: "Instance renamed",
        message: `Updated name to "${trimmed}".`,
        type: "success",
        autoCloseMs: 2500,
      });
    } catch (e: any) {
      showToast({
        title: "Failed to rename",
        message: typeof e === "string" ? e : (e as Error).message ?? "Unknown error",
        type: "error",
      });
    } finally {
      setRenaming(false);
    }
  };

  /** Display label for a preset ID — matches the strings in Settings.tsx. */
  const presetLabel = (id: string): string => {
    if (id === "g1gc") return "Client G1GC";
    if (id === "zgc") return "Generational ZGC";
    if (id === "shenandoah") return "Adaptive Shenandoah";
    return id.toUpperCase();
  };

  /** Multiset equality — JVM flag order doesn't change semantics, so two
   *  flag lists with the same contents in any order are considered equal. */
  const argsListsEqual = (a: string[], b: string[]): boolean => {
    if (a.length !== b.length) return false;
    const sa = [...a].sort();
    const sb = [...b].sort();
    for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return false;
    return true;
  };

  /** Whether the given flag list matches any known preset's flags. Memory
   *  args (`-Xmx`/`-Xms`) are excluded from comparison since the slider
   *  controls them separately and they're never part of the editor's text. */
  const matchesAnyPreset = (args: string[]): boolean => {
    const cleaned = args.filter(a => !a.startsWith("-Xmx") && !a.startsWith("-Xms"));
    const presets = knownPresets();
    for (const flags of Object.values(presets)) {
      if (argsListsEqual(cleaned, flags)) return true;
    }
    return false;
  };

  /** Whether the current editor contents are preset-equal — i.e. the global
   *  preset is effectively in control. Reactive because it depends on both
   *  the textarea text and the loaded preset map. */
  const isCurrentlyPreset = (): boolean => {
    const text = extraArgsText().trim();
    if (!text) return true;
    const args = text.split(/\s+/).filter(a => a.trim());
    return matchesAnyPreset(args);
  };

  // Sync editor text whenever instance changes or settings tab opens.
  // We first load the known-preset map and global preset name (so the
  // "Active preset" label and the preset-equal detection are accurate),
  // then decide what to show:
  //   • saved extra_args matches a preset → show *current* preset flags
  //     (so a global preset switch is reflected immediately),
  //   • saved extra_args is genuinely customized → show those,
  //   • no saved extra_args → show current preset flags.
  createEffect(() => {
    gcTick(); // re-derive when the global GC preset changes
    const inst = instance();
    if (!inst || mainTab() !== "settings") return;
    const id = activeInstanceId();
    if (!id) return;

    // Refresh the adaptive-RAM state in lockstep — keeps the read-only
    // memory display + slider gating in sync with the same instance/tab
    // signals that drive the rest of the settings tab.
    refreshAdaptive();

    Promise.all([
      getKnownPresetArgs(id).catch(() => ({} as Record<string, string[]>)),
      getSettings().catch(() => null),
    ]).then(([presets, settings]) => {
      setKnownPresets(presets);
      if (settings) setGlobalPreset(settings.gc_preset);

      const userArgs = (inst.java.extra_args || []).filter(a => a.trim());
      const isPresetEqual = userArgs.length === 0 || (() => {
        const cleaned = userArgs.filter(a => !a.startsWith("-Xmx") && !a.startsWith("-Xms"));
        for (const flags of Object.values(presets)) {
          if (cleaned.length === flags.length) {
            const sa = [...cleaned].sort();
            const sb = [...flags].sort();
            if (sa.every((v, i) => v === sb[i])) return true;
          }
        }
        return false;
      })();

      if (!isPresetEqual && userArgs.length > 0) {
        setExtraArgsText(userArgs.join("\n"));
      } else {
        // Preset-equal or empty — render current preset flags so the editor
        // tracks the global setting live.
        getPresetJvmArgs(id).then((args) => {
          const filtered = args.filter(a => !a.startsWith("-Xmx") && !a.startsWith("-Xms"));
          setExtraArgsText(filtered.join("\n"));
        }).catch(() => {});
      }
    });
  });

  // Line-number gutter
  const lineNumbers = (): number[] => {
    const text = extraArgsText();
    const count = Math.max(text.split("\n").length, 1);
    return Array.from({ length: count }, (_, i) => i + 1);
  };

  // Space → newline so each flag lives on its own line
  const handleArgsKeyDown = (e: KeyboardEvent) => {
    if (e.key === " " || e.code === "Space") {
      e.preventDefault();
      const ta = e.currentTarget as HTMLTextAreaElement;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const next = ta.value.slice(0, start) + "\n" + ta.value.slice(end);
      setExtraArgsText(next);
      requestAnimationFrame(() => {
        ta.selectionStart = ta.selectionEnd = start + 1;
      });
    }
  };

  const handleArgsBlur = async () => {
    const inst = instance();
    if (!inst) return;
    const args = extraArgsText().split(/\s+/).filter(a => a.trim());
    // If the user's flags exactly match a known preset, save empty
    // `extra_args` instead. The launch path treats empty extras as "use the
    // global preset" — keeping it empty means switching the global preset
    // in Settings actually takes effect on next launch instead of being
    // shadowed forever by stale preset-equal extras.
    const argsToSave = matchesAnyPreset(args) ? [] : args;
    try {
      await updateInstanceOptions(inst.id, { extraArgs: argsToSave });
      await refetchInstances();
      // Keep the editor visually unchanged regardless of what we persisted.
      setExtraArgsText(args.join("\n"));
    } catch (err) {
      console.error("Save extra args failed:", err);
      showToast({ title: "Failed to save Java arguments", message: String(err), type: "error" });
    }
  };

  const totalPages = () => Math.max(1, Math.ceil(totalHits() / PAGE_SIZE));

  // Load files when tab switches
  createEffect(() => {
    if (mainTab() === "files" && instance()) {
      loadFiles();
    }
  });

  createEffect(() => {
    if (mainTab() === "worlds" && instance()) {
      loadWorlds();
    }
  });

  // Logs are streamed into a global buffer (`gameLogs` in App.tsx) so
  // they persist across screen navigation. Subscribing to the
  // `game-log` event happens once at App level — no per-screen listener
  // needed here.
  //
  // Logs persist for the lifetime of the launcher session — so users can
  // exit Minecraft, switch back to the Logs tab, and still review the
  // output from the play session that just ended. The in-memory log buffer
  // is naturally wiped when the launcher itself exits (signals don't
  // persist), which is exactly the "fresh start on relaunch" behavior we
  // want without explicit work here.

  // Auto-scroll is handled by the .log-viewer-frame ref callback below
  // (scroll listener + MutationObserver gated on autoScrollLogs). No separate
  // effect here — a second mechanism would fight the user's scroll intent.

  /**
   * Reset to page 1 and re-search when the *shape* of the browse query changes.
   *
   * The dependency list is deliberate and exhaustive: category, the column-aware
   * page size, and which instance is open. Everything else that affects the query
   * — source, sort, search text, page — is driven by its own handler that calls
   * `doSearch` directly.
   *
   * `doSearch` runs inside `untrack` because calling it synchronously from an
   * effect body makes every signal it reads a dependency of this effect. That had
   * two visible consequences: installing a mod refetched `instances`, which
   * `doSearch` reads, which threw the user back to page 1 mid-browse; and every
   * keystroke re-ran this effect immediately, firing a search alongside the
   * debounced one and doubling the request rate against a rate-limited API. Same
   * root cause as the `refreshUpdates` effect above — depending on the whole
   * `instances` resource when only one field is needed.
   */
  createEffect(() => {
    if (mainTab() !== "content" || contentTab() !== "browse") return;
    browseFilter();
    activeInstanceId();
    untrack(() => {
      if (instance()) {
        setCurrentPage(1);
        doSearch(1);
      }
    });
  });



  const loadFiles = async () => {
    const inst = instance();
    if (!inst) return;
    try {
      const result = await listInstanceFiles(inst.id, filePath());
      setFiles(result);
    } catch (e) { console.error(e); }
  };

  const loadWorlds = async () => {
    const inst = instance();
    if (!inst) return;
    try {
      const result = await listInstanceWorlds(inst.id);
      setWorlds(result);
    } catch (e) { console.error(e); }
  };

  const navigateToFolder = (path?: string) => {
    setFilePath(path);
    setFileSearch("");
    loadFiles();
  };

  const navigateUp = () => {
    const current = filePath();
    if (!current) return;
    const parts = current.split("/");
    parts.pop();
    setFilePath(parts.length > 0 ? parts.join("/") : undefined);
    setFileSearch("");
    loadFiles();
  };

  let searchTimeout: number | undefined;
  let pageTimeout: number | undefined;
  onCleanup(() => {
    if (searchTimeout) clearTimeout(searchTimeout);
    if (pageTimeout) clearTimeout(pageTimeout);
  });

  // Monotonic request token. Every doSearch call captures its own value
  // before awaiting and only commits results when the captured token still
  // equals the latest — otherwise the user has changed source / sort /
  // filter / page / view in the meantime and an in-flight reply is no
  // longer relevant. This subsumes the older `currentPage()` page-staleness
  // guard (page changes also bump the token) and additionally protects
  // source-toggle, which previously had no guard at all and could let a
  // slow Modrinth reply clobber a fast CurseForge reply (or vice versa).
  let searchToken = 0;

  const doSearch = async (page?: number) => {
    const inst = instance();
    if (!inst) return;

    if (inst.loader.type === "vanilla" && (browseFilter() === "mod" || browseFilter() === "shader")) {
      setSearchResults([]);
      setTotalHits(0);
      setSearching(false);
      return;
    }

    const p = page || currentPage();
    const offset = (p - 1) * PAGE_SIZE;
    const token = ++searchToken;
    setSearching(true);
    try {
      // Version resolution:
      // An empty `browseVersion` means use the instance's active version.
      // "any" means explicitly search across all game versions (empty string sent to backend).
      // A specific version string (e.g. "1.20.1") scopes search to that version.
      const bv = browseVersion().trim();
      const version = bv === "any" ? "" : (bv ? bv.replace(/\.+$/, "") : inst.game_version);
      const filter = browseFilter();

      const source = modSource();
      const result = source === "curseforge"
        ? await searchCurseforge(searchQuery(), inst.loader.type, version, offset, PAGE_SIZE, sortBy(), filter)
        : await searchMods(searchQuery(), inst.loader.type, version, offset, PAGE_SIZE, sortBy(), filter);

      if (token !== searchToken) return; // superseded by a newer request
      setSearchResults(result.hits);
      setTotalHits(result.total_hits);
    } catch (e) {
      if (token !== searchToken) return; // superseded; ignore stale error
      // Surface the failure so an empty Browse pane is never silent. A
      // transient rate-limit or network blip would otherwise leave the
      // user staring at an empty grid with no indication of why.
      console.error("Search failed:", e);
      showToast({
        title: `${modSource() === "curseforge" ? "CurseForge" : "Modrinth"} search failed`,
        message: typeof e === "string" ? e : "Couldn't load results — try again.",
        type: "error",
      });
    } finally {
      if (token === searchToken) setSearching(false);
    }
  };

  // Close the detail overlay when the underlying list changes. Reading the
  // signals here rather than clearing at each call site means a new way of
  // changing the results can't forget to do it, and it stops the overlay from
  // describing a project that's no longer in the results.
  createEffect(() => {
    searchResults();
    modSource();
    browseFilter();
    currentPage();
    if (contentTab() === "browse") {
      setSelectedInspectKey(null);
    }
  });

  createEffect(on([contentTab, mainTab], () => {
    setSelectedInspectKey(null);
  }, { defer: true }));

  /**
   * Row click. Multi-select owns the gesture while it's active; otherwise the
   * row selects into the live side Inspector.
   */
  const handleCardClick = (mod: ModHit) => {
    if (selectMode()) {
      if (browseDragConsumedClick) {
        browseDragConsumedClick = false;
        return;
      }
      if (!isModInstalled(mod.project_id)) toggleSelectItem(mod);
      return;
    }
    setDetailModSource(modSource());
    setSelectedInspectKey(`browse:${mod.project_id}`);
  };

  const handleInstalledCardClick = (mod: any) => {
    setSelectedInspectKey(`inst:${mod.id}`);
  };

  const handleSourceToggle = () => {
    setModSource(modSource() === "modrinth" ? "curseforge" : "modrinth");
    setCurrentPage(1);
    doSearch(1);
  };

  const handleSearch = (query: string) => {
    setSearchQuery(query);
    setCurrentPage(1);
    clearTimeout(searchTimeout);
    searchTimeout = window.setTimeout(() => doSearch(1), 300);
  };

  const handleSortChange = (sort: string) => { setSortBy(sort); setCurrentPage(1); doSearch(1); };

  const goToPage = (page: number) => {
    if (page < 1 || page > totalPages()) return;
    setCurrentPage(page);
    clearTimeout(pageTimeout);
    pageTimeout = window.setTimeout(() => {
      doSearch(page);
    }, 150); // Debounce rapid slider changes
  };

  // ─── Installed tab: client-side filter & pagination ──────────────────
  const installedFiltered = createMemo((): any[] => {
    const mods = instanceMods();
    const f = installedFilter();
    const q = installedSearch().trim().toLowerCase();
    const updates = modUpdates();
    const loaderType = instance()?.loader?.type;

    const filtered = mods.filter((m: any) => {
      if (f === "updates") {
        if (!updates.has(m.project_id) || !isInstalledModCompatible(m, loaderType)) return false;
      } else {
        const cat = resolveItemCategory(m, loaderType);
        if (f !== "all" && cat !== f) return false;
      }
      // Managed companion mod jars are rendered as the dedicated managed card, not in the general mod grid.
      if (m.filename && m.filename.startsWith("vermeil-") && m.filename.includes("+")) return false;
      if (q) {
        const haystack = ((m.title || m.filename) + " " + (m.description || "")).toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
    // Backend pushes new mods to the end of the Vec, so the array is
    // already in install order (oldest → newest). Reverse for newest-first.
    const baseSorted = installedSort() === "newest" ? filtered.slice().reverse() : filtered.slice();

    // Priority float: when updates exist and not already viewing the updates-only filter,
    // float cards with pending updates to the top so they appear immediately on Page 1.
    if (updates.size > 0 && f !== "updates") {
      const withUpdates: any[] = [];
      const withoutUpdates: any[] = [];
      for (const m of baseSorted) {
        if (updates.has(m.project_id) && isInstalledModCompatible(m, loaderType)) {
          withUpdates.push(m);
        } else {
          withoutUpdates.push(m);
        }
      }
      return [...withUpdates, ...withoutUpdates];
    }

    return baseSorted;
  });

  // Revert back to "all" if the user was on the "updates" filter and all updates completed
  createEffect(() => {
    if (installedFilter() === "updates" && totalUpdateCount() === 0) {
      setInstalledFilter("all");
    }
  });

  const showCompanion = (): boolean => {
    const inst = instance();
    if (!inst || !(inst as any).ingame_cape_supported) return false;
    const globalCompanion = settings()?.enable_companion_mod ?? true;
    const hasJarOnDisk = Boolean(inst.companion_version || (instanceDetail() as any)?.companion_version);
    if (!globalCompanion && !hasJarOnDisk) return false;
    const f = installedFilter();
    if (f === "updates") {
      if (!companionUpdate()) return false;
    } else if (f !== "all" && f !== "mod") {
      return false;
    }
    const q = installedSearch().trim().toLowerCase();
    if (q && !"vermeil companion mod".includes(q)) return false;
    return true;
  };

  const totalInstalledCount = () => (showCompanion() ? 1 : 0) + installedFiltered().length;
  const installedTotalPages = () => Math.max(1, Math.ceil(totalInstalledCount() / PAGE_SIZE));

  const goToInstalledPage = (page: number) => {
    if (page < 1 || page > installedTotalPages()) return;
    setInstalledPage(page);
  };

  // Reset to page 1 when filter, search, sort, or active instance changes
  createEffect(() => {
    installedFilter();
    installedSearch();
    installedSort();
    activeInstanceId();
    setInstalledPage(1);
  });

  // Clamp page if item count shrinks
  createEffect(() => {
    const total = installedTotalPages();
    if (installedPage() > total) {
      setInstalledPage(total);
    }
  });

  const pagedInstalledMods = (): any[] => {
    const mods = installedFiltered();
    const size = PAGE_SIZE;
    const page = installedPage();
    const hasComp = showCompanion();

    if (hasComp) {
      if (page === 1) {
        return mods.slice(0, Math.max(0, size - 1));
      }
      const start = (page - 1) * size - 1;
      return mods.slice(start, start + size);
    }

    const start = (page - 1) * size;
    return mods.slice(start, start + size);
  };

  const favoritesTotalPages = () => Math.max(1, Math.ceil(instanceFavorites().length / PAGE_SIZE));
  const goToFavoritesPage = (page: number) => {
    if (page < 1 || page > favoritesTotalPages()) return;
    setFavoritesPage(page);
  };
  createEffect(() => {
    favoritesFilter();
    favoritesSearch();
    favoritesSort();
    activeInstanceId();
    setFavoritesPage(1);
  });
  createEffect(() => {
    const total = favoritesTotalPages();
    if (favoritesPage() > total) setFavoritesPage(total);
  });
  const pagedFavorites = () => {
    const start = (favoritesPage() - 1) * PAGE_SIZE;
    return instanceFavorites().slice(start, start + PAGE_SIZE);
  };

  // Push pagination state into the native centered Pagination Dock when
  // Browse, Installed, or Favorites has multiple pages. Both the Ledger and
  // Inspector reserve bottom clearance so the dock stays strictly centered at 50%.
  createEffect(() => {
    if (mainTab() !== "content") {
      setDockPagination(null);
      return;
    }
    if (contentTab() === "browse" && totalPages() > 1) {
      if (instance()?.loader?.type === "vanilla" && (browseFilter() === "mod" || browseFilter() === "shader")) {
        setDockPagination(null);
      } else {
        setDockPagination({ current: currentPage(), total: totalPages(), onPageChange: goToPage });
      }
    } else if (contentTab() === "installed" && installedTotalPages() > 1) {
      setDockPagination({ current: installedPage(), total: installedTotalPages(), onPageChange: goToInstalledPage });
    } else if (contentTab() === "favorites" && favoritesTotalPages() > 1) {
      setDockPagination({ current: favoritesPage(), total: favoritesTotalPages(), onPageChange: goToFavoritesPage });
    } else {
      setDockPagination(null);
    }
  });

  /**
   * Install a mod from the Browse tab.
   *
   * `versionId` comes from the expanded card's version picker and installs that
   * exact version (a Modrinth version id or a CurseForge file id). Omitted — the
   * plain Install button — lets the backend resolve the newest compatible one.
   */
  const handleInstallMod = (mod: ModHit, versionId?: string) => {
    const inst = instance();
    if (!inst) return;
    const cat = (contentTab() === "favorites" && (mod as any).category)
      ? (mod as any).category
      : resolveItemCategory(mod, inst.loader.type, browseFilter());
    enqueueInstallTask({
      title: mod.title,
      projectId: mod.project_id,
      category: cat,
      instanceId: inst.id,
      meta: {
        iconUrl: mod.icon_url,
        loader: inst.loader.type,
        gameVersion: inst.game_version,
        author: mod.author,
      },
      execute: async (dlId: string) => {
        try {
          const isCf = (mod as any).source === "curseforge" || detailModSource() === "curseforge" || (contentTab() === "browse" && modSource() === "curseforge") || /^\d+$/.test(mod.project_id);
          const resultJson = isCf
            ? await installCfModToInstance(inst.id, mod.project_id, inst.loader.type, inst.game_version, cat, versionId)
            : await installModToInstance(inst.id, mod.project_id, inst.loader.type, inst.game_version, cat, versionId);
          setLocalInstalled(prev => { const s = new Set(prev); s.add(mod.project_id); return s; });
          try {
            const result = JSON.parse(resultJson);
            const depsInstalled: number = result.deps_installed ?? 0;
            const depTitles: string[] = result.dep_titles ?? [];
            const depIssues: DependencyIssue[] = result.issues ?? [];
            const vnum: string | undefined = result.mod_entry?.version_number ?? undefined;
            const metaUpdates = {
              iconUrl: result.mod_entry?.icon_url || mod.icon_url || undefined,
              author: result.mod_entry?.author || mod.author || undefined,
              category: result.mod_entry?.category || cat,
            };
            if (depsInstalled > 0) {
              // Show up to 3 dep titles inline; fall back to count for the rest.
              const preview = depTitles.slice(0, 3).join(", ");
              const more = depTitles.length > 3 ? ` +${depTitles.length - 3} more` : "";
              const message = depTitles.length > 0
                ? `${mod.title} with ${preview}${more}`
                : `${mod.title} (+${depsInstalled} dep${depsInstalled === 1 ? "" : "s"})`;
              completeDownload(dlId, message, vnum, metaUpdates);
            } else {
              completeDownload(dlId, undefined, vnum, metaUpdates);
            }
            // Show structured per-dep modal for missing/incompatible/failed deps.
            if (depIssues.length > 0) {
              reportDependencyIssues(mod.title, depIssues);
            }
          } catch {
            completeDownload(dlId);
          }
          await refetchInstances();
          await refetchDetail();
        } catch (err: any) {
          const errStr = typeof err === "string" ? err : (err?.message || String(err));
          // If automatic resolution failed because no strictly compatible release was found,
          // prompt the user so they can force-install the latest available release.
          const isCompatIssue = !versionId && (
            errStr.toLowerCase().includes("supports mc") ||
            errStr.toLowerCase().includes("no compatible version") ||
            errStr.toLowerCase().includes("no version satisfies") ||
            errStr.toLowerCase().includes("supports fabric") ||
            errStr.toLowerCase().includes("supports forge") ||
            errStr.toLowerCase().includes("supports neoforge")
          );

          if (isCompatIssue) {
            failDownload(dlId, "Compatibility issue — confirmation required");
            handleCardInstall(mod, true);
            return;
          }
          throw err;
        }
      },
    });
  };

  /**
   * Card "+ Install" handler.
   * Checks compatibility upfront:
   * - If compatible: installs immediately (1-click install).
   * - If not strictly compatible: prompts user via Compatibility Notice modal,
   *   allowing them to force-install the latest version anyway, browse all versions,
   *   or cancel.
   */
  const handleCardInstall = async (mod: ModHit, forcePrompt: boolean = false) => {
    const inst = instance();
    if (!inst) return;
    const cat = (contentTab() === "favorites" && (mod as any).category)
      ? (mod as any).category
      : resolveItemCategory(mod, inst.loader.type, browseFilter());
    if (!forcePrompt && checkModCompatibility(mod, inst.game_version, inst.loader.type, cat)) {
      handleInstallMod(mod);
      return;
    }

    const initialLatestId = mod.latest_version || undefined;
    const initialLatestName = mod.version_name || undefined;

    setIncompatiblePrompt({
      mod,
      category: cat,
      gameVersion: inst.game_version,
      loader: inst.loader.type,
      latestVersionId: initialLatestId,
      latestVersionName: initialLatestName,
      supportedVersions: mod.versions || [],
      resolvingVersion: !initialLatestId,
    });

    if (!initialLatestId) {
      try {
        if (modSource() === "curseforge") {
          const files = await getCfModFiles(mod.project_id, inst.loader.type, inst.game_version);
          if (files && files.length > 0) {
            setIncompatiblePrompt(prev => prev && prev.mod.project_id === mod.project_id ? {
              ...prev,
              latestVersionId: files[0].id,
              latestVersionName: files[0].name || prev.latestVersionName,
              resolvingVersion: false,
            } : prev);
          } else {
            setIncompatiblePrompt(prev => prev ? { ...prev, resolvingVersion: false } : null);
          }
        } else {
          const versions = await getModVersions(mod.project_id, inst.loader.type, inst.game_version, cat);
          if (versions && versions.length > 0) {
            setIncompatiblePrompt(prev => prev && prev.mod.project_id === mod.project_id ? {
              ...prev,
              latestVersionId: versions[0].id,
              latestVersionName: versions[0].name || prev.latestVersionName,
              resolvingVersion: false,
            } : prev);
          } else {
            setIncompatiblePrompt(prev => prev ? { ...prev, resolvingVersion: false } : null);
          }
        }
      } catch (e) {
        console.warn("Could not resolve latest version for prompt:", e);
        setIncompatiblePrompt(prev => prev ? { ...prev, resolvingVersion: false } : null);
      }
    }
  };

  const toggleSelectItem = (mod: ModHit) => {
    const map = new Map(selectedItems());
    if (map.has(mod.project_id)) {
      map.delete(mod.project_id);
    } else {
      const cat = resolveItemCategory(mod, instance()?.loader?.type, browseFilter());
      map.set(mod.project_id, { mod, category: cat });
    }
    setSelectedItems(map);
  };

  /// Apply an available update for a Modrinth- or CurseForge-sourced entry.
  /// Reuses the install-flow's structured error envelope so any compatibility
  /// issues during the dependency walk are surfaced through the existing modal.
  const handleUpdateMod = (projectId: string, modTitle: string) => {
    const inst = instance();
    if (!inst) return;
    const existing = instanceMods().find((m: any) => m.project_id === projectId);
    const pendingUpdate = modUpdates().get(projectId);
    const cat = existing ? resolveItemCategory(existing, inst.loader.type) : "mod";
    const initialIcon: string | undefined = existing?.icon_url || undefined;
    const initialAuthor: string | undefined = existing?.author || undefined;
    const initialVersion: string | undefined = pendingUpdate?.latest_version_number || undefined;
    enqueueInstallTask({
      title: modTitle,
      projectId,
      category: cat,
      instanceId: inst.id,
      meta: {
        iconUrl: initialIcon,
        loader: inst.loader.type,
        gameVersion: inst.game_version,
        author: initialAuthor,
        versionNumber: initialVersion,
      },
      execute: async (dlId: string) => {
        const resultJson = await applyModUpdate(inst.id, projectId);
        // Clear the pill optimistically; the next refresh confirms.
        setModUpdates(prev => {
          const next = new Map(prev);
          next.delete(projectId);
          return next;
        });
        let updatedVersion = initialVersion;
        let updatedIcon = initialIcon;
        let updatedAuthor = initialAuthor;
        let updatedCategory = cat;
        let resolvedTitle = modTitle;
        try {
          const result = JSON.parse(resultJson);
          const entry = result.mod_entry;
          if (entry) {
            if (entry.version_number) updatedVersion = entry.version_number;
            if (entry.icon_url) updatedIcon = entry.icon_url;
            if (entry.author) updatedAuthor = entry.author;
            if (entry.category) updatedCategory = entry.category;
            if (entry.title) resolvedTitle = entry.title;
          }
          const issues: DependencyIssue[] = result.issues ?? [];
          if (issues.length > 0) {
            reportDependencyIssues(resolvedTitle, issues);
          }
        } catch {
          // Older command shape — ignore.
        }
        await refetchInstances();
        await refetchDetail();
        completeDownload(dlId, resolvedTitle, updatedVersion, {
          iconUrl: updatedIcon,
          author: updatedAuthor,
          category: updatedCategory,
        });
        // Re-check in case the update introduced new mods that themselves have
        // pending updates (rare but possible with deep dep trees).
        refreshUpdates();
      },
    });
  };

  const handleUpdateAll = () => {
    const inst = instance();
    if (!inst) return;
    const mods = instanceMods();
    let queued = 0;
    for (const [projectId, update] of modUpdates()) {
      if (isTaskQueuedOrActive(projectId, inst.id)) continue;
      const mod = mods.find((m: any) => m.project_id === projectId);
      const title = mod?.title || mod?.filename || update.latest_filename;
      handleUpdateMod(projectId, title);
      queued++;
    }
    const compUpd = companionUpdate();
    if (compUpd && !companionUpdating()) {
      handleUpdateCompanion(queued > 0);
      queued++;
    }
    if (queued > 0) {
      showToast({
        title: "Updates Queued",
        message: `Queued ${queued} update${queued === 1 ? "" : "s"} for installation.`,
        type: "success",
      });
    }
  };

  const handleConvertMod = (mod: any) => {
    const inst = instance();
    if (!inst) return;
    const modTitle = mod.title || mod.filename;
    const isCf = mod.source === "curseforge" || (mod.source === "modpack" && /^\d+$/.test(mod.project_id));
    const cat = resolveItemCategory(mod, inst.loader.type);
    enqueueInstallTask({
      title: modTitle,
      projectId: mod.project_id,
      category: cat,
      instanceId: inst.id,
      meta: {
        iconUrl: mod.icon_url || undefined,
        loader: inst.loader.type,
        gameVersion: inst.game_version,
        author: mod.author || undefined,
      },
      execute: async (dlId: string) => {
        try {
          const resultJson = isCf
            ? await installCfModToInstance(inst.id, mod.project_id, inst.loader.type, inst.game_version, cat)
            : await installModToInstance(inst.id, mod.project_id, inst.loader.type, inst.game_version, cat);
          try {
            const result = JSON.parse(resultJson);
            const depIssues: DependencyIssue[] = result.issues ?? [];
            const vnum: string | undefined = result.mod_entry?.version_number ?? undefined;
            completeDownload(dlId, result.mod_entry?.title || undefined, vnum, {
              iconUrl: result.mod_entry?.icon_url || mod.icon_url || undefined,
              author: result.mod_entry?.author || mod.author || undefined,
              category: result.mod_entry?.category || cat,
            });
            if (depIssues.length > 0) {
              reportDependencyIssues(modTitle, depIssues);
            }
          } catch {
            completeDownload(dlId);
          }
          await refetchInstances();
          await refetchDetail();
          refreshUpdates();
        } catch (err: any) {
          const errStr = typeof err === "string" ? err : (err?.message || String(err));
          failDownload(dlId, errStr);
          showToast({
            title: `Cannot convert ${modTitle}`,
            message: errStr,
            type: "error",
          });
        }
      },
    });
  };

  const handleBulkInstall = () => {
    const inst = instance();
    if (!inst) return;
    const items = Array.from(selectedItems().values());
    if (items.length === 0) return;

    setBulkInstalling(true);
    setSelectMode(false);
    setSelectedItems(new Map());

    startBulkBatch(items.length);

    // Aggregate dependency issues across the whole batch so the modal at the
    // end lists everything in one place rather than firing per-item.
    const aggregateIssues: DependencyIssue[] = [];
    let completedCount = 0;

    // Process items sequentially in queue to avoid rate limits and instance.json race conditions
    for (const { mod, category } of items) {
      enqueueInstallTask({
        title: mod.title,
        projectId: mod.project_id,
        category,
        instanceId: inst.id,
        meta: {
          iconUrl: mod.icon_url,
          loader: inst.loader.type,
          gameVersion: inst.game_version,
          author: mod.author,
        },
        execute: async (dlId: string) => {
          try {
            const resultJson = modSource() === "curseforge"
              ? await installCfModToInstance(inst.id, mod.project_id, inst.loader.type, inst.game_version, category)
              : await installModToInstance(inst.id, mod.project_id, inst.loader.type, inst.game_version, category);
            setLocalInstalled(prev => { const s = new Set(prev); s.add(mod.project_id); return s; });
            try {
              const result = JSON.parse(resultJson);
              const depIssues: DependencyIssue[] = result.issues ?? [];
              aggregateIssues.push(...depIssues);
              completeDownload(dlId, undefined, result.mod_entry?.version_number ?? undefined, {
                iconUrl: result.mod_entry?.icon_url || mod.icon_url || undefined,
                author: result.mod_entry?.author || mod.author || undefined,
                category: result.mod_entry?.category || category,
              });
            } catch {
              // resultJson might not be valid JSON for older command shapes — ignore
              completeDownload(dlId);
            }
          } catch (e: any) {
            const errStr = typeof e === "string" ? e : (e?.message || `Failed to install ${mod.title}`);
            failDownload(dlId, errStr);
            console.error(`Bulk install failed for ${mod.title}:`, e);
          } finally {
            completedCount++;
            await refetchInstances();
            await refetchDetail();
            if (completedCount >= items.length) {
              endBulkBatch();
              setBulkInstalling(false);
              // Surface every issue collected during the batch in one modal.
              if (aggregateIssues.length > 0) {
                reportDependencyIssues(`${items.length} items`, aggregateIssues);
              }
            }
          }
        },
      });
    }
  };

  // Note: launching/stopping is now handled by the floating dock's center
  // button (`FloatingDock.tsx`). The previous inline play/stop button on
  // the instance context bar has been removed.

  const isModInstalled = (projectId: string): boolean => localInstalled().has(projectId) || (instanceMods().some((m: any) => m.project_id === projectId) || false);

  /// Installed-content count for the active category — shown beside the filter
  /// row (not on the buttons, so they keep a fixed width).
  const installedActiveCount = (): number => {
    const mods = instanceMods();
    const f = installedFilter();
    if (f === "updates") return totalUpdateCount();
    return f === "all" ? mods.length : mods.filter((m: any) => resolveItemCategory(m, instance()?.loader?.type) === f).length;
  };

  /// Loaders we recognize on Modrinth project `categories`. Modrinth bundles
  /// loader IDs into the same array as content categories, so we filter to
  /// just the loader subset for the badge row.
  const KNOWN_LOADERS = new Set(["fabric", "forge", "neoforge", "quilt", "datapack", "iris", "optifine", "vanilla"]);

  /// Extract every loader a project supports from its `categories` array.
  /// Returns them in a stable order so a project that supports both Fabric and
  /// Quilt always renders Fabric first. Empty when no known loader is present.
  const LOADER_ORDER = ["fabric", "quilt", "forge", "neoforge", "datapack", "iris", "optifine", "vanilla"];
  const extractLoaders = (categories?: string[]): string[] => {
    const found = new Set<string>();
    for (const c of (categories || [])) {
      if (KNOWN_LOADERS.has(c)) found.add(c);
    }
    // For shaders on CurseForge, "vanilla" appears as a category but isn't
    // meaningful as a loader badge — CF doesn't track iris/optifine support.
    // Drop it so the card doesn't show a misleading "vanilla" pill.
    if (browseFilter() === "shader" && modSource() === "curseforge") {
      found.delete("vanilla");
    }
    return LOADER_ORDER.filter(l => found.has(l));
  };

  /// Clean tags for Browse cards (loader + primary category/tag) matching reference UI
  const extractCardTags = (categories?: string[]): { loader?: string; tag?: string } => {
    const cats = categories || [];
    const instLoader = instance()?.loader?.type;
    const loaders = extractLoaders(cats);
    const loader = loaders.find(l => l === instLoader) || loaders[0];
    const nonLoader = cats.find(c => !KNOWN_LOADERS.has(c));
    const tag = nonLoader ? nonLoader.charAt(0).toUpperCase() + nonLoader.slice(1) : undefined;
    return { loader, tag };
  };

  const getLineSeverity = (line: string): "error" | "warn" | "none" => {
    if (
      line.includes("/ERROR") ||
      line.includes("/FATAL") ||
      line.includes("[ERROR]") ||
      line.includes("[FATAL]") ||
      line.includes("ERROR:") ||
      line.includes("FATAL:") ||
      line.startsWith("Exception in thread")
    ) {
      return "error";
    }
    if (
      line.includes("/WARN") ||
      line.includes("/WARNING") ||
      line.includes("[WARN]") ||
      line.includes("[WARNING]") ||
      line.includes("WARN:") ||
      line.includes("WARNING:")
    ) {
      return "warn";
    }
    return "none";
  };

  const isContinuationLine = (line: string): boolean => {
    return (
      line.startsWith("\tat ") ||
      line.startsWith("    at ") ||
      line.startsWith("\t...") ||
      line.startsWith("    ...") ||
      line.startsWith("Caused by:") ||
      line.startsWith("\tSuppressed:")
    );
  };

  const getLineClass = (line: string): string => {
    const sev = getLineSeverity(line);
    if (sev === "error") return "log-error";
    if (sev === "warn") return "log-warn";
    if (isContinuationLine(line)) return "log-error log-trace";
    return "";
  };

  const toggleLogFilter = (filter: string) => {
    const current = new Set(logFilters());
    if (filter === "all") {
      setLogFilters(new Set(["all"]));
    } else {
      current.delete("all");
      if (current.has(filter)) {
        current.delete(filter);
        if (current.size === 0) current.add("all");
      } else {
        current.add(filter);
      }
      setLogFilters(current);
    }
    requestAnimationFrame(() => {
      if (!viewerEl) return;
      if (autoScrollLogs()) {
        snapToBottom();
      } else {
        viewerEl.scrollTop = 0;
        lastScrollTop = 0;
      }
    });
  };

  const filteredLogs = createMemo(() => {
    const filters = logFilters();
    const search = logSearch().trim().toLowerCase();
    const allLines = logs();

    const filterAll = filters.has("all");
    const filterError = filters.has("error");
    const filterWarn = filters.has("warn");

    if (filterAll && !search) {
      return allLines;
    }

    const result: string[] = [];
    let keepContinuation = false;

    for (let i = 0; i < allLines.length; i++) {
      const line = allLines[i];
      let matches = false;

      if (filterAll) {
        matches = true;
      } else {
        const sev = getLineSeverity(line);
        if (sev === "error" && filterError) {
          matches = true;
          keepContinuation = true;
        } else if (sev === "warn" && filterWarn) {
          matches = true;
          keepContinuation = true;
        } else if (keepContinuation && isContinuationLine(line)) {
          matches = true;
        } else {
          keepContinuation = false;
        }
      }

      if (matches && (!search || line.toLowerCase().includes(search))) {
        result.push(line);
      }
    }

    return result;
  });

  /** Convert an installed mod record into an InspectedContent entry for the live Inspector. */
  const installedToInspectItem = (mod: any): InspectedContent => {
    const itemCat = resolveItemCategory(mod, instance()?.loader?.type);
    if (!mod.project_id) {
      return { kind: "local", installedMod: mod, category: itemCat };
    }
    const isCf = mod.source === "curseforge" || /^\d+$/.test(mod.project_id);
    const src: "modrinth" | "curseforge" = isCf ? "curseforge" : "modrinth";
    const compatible = isInstalledModCompatible(mod, instance()?.loader?.type);
    const displayLoader = getInstalledModDisplayLoader(mod, instance()?.loader?.type);
    const hit: ModHit = {
      project_id: mod.project_id,
      slug: mod.slug || mod.project_id,
      title: mod.title || mod.filename,
      description: mod.description || "",
      icon_url: mod.icon_url || null,
      downloads: 0,
      follows: 0,
      client_side: null,
      server_side: null,
      categories: mod.loaders || [],
      versions: mod.game_versions || [],
      latest_version: mod.version_id,
      version_name: mod.version_number,
      author: mod.author,
      project_type: itemCat,
    };
    (hit as any).category = itemCat;
    (hit as any).source = src;
    return {
      kind: "mod",
      mod: hit,
      source: src,
      category: itemCat,
      loaders: mod.loaders || [],
      installedMod: mod,
      compatible,
      incompatibleReason: compatible ? undefined : `Built for ${displayLoader}`,
      update: modUpdates().get(mod.project_id),
    };
  };

  /** Resolved item currently displayed in the live side Inspector.
   *  Declared after all list helpers so createMemo never hits a TDZ on setup. */
  const inspectedContent = createMemo<InspectedContent | null>(() => {
    const key = selectedInspectKey();
    const tab = contentTab();
    const inst = instance();

    if (tab === "installed") {
      const hasComp = showCompanion() && installedPage() === 1;
      const list = pagedInstalledMods();
      if (key === "companion" && hasComp) return { kind: "companion" };
      if (key && key.startsWith("inst:")) {
        const id = key.slice(5);
        const found = list.find((m: any) => m.id === id);
        if (found) return installedToInspectItem(found);
      }
      if (hasComp) return { kind: "companion" };
      if (list.length > 0) return installedToInspectItem(list[0]);
      return null;
    }

    if (tab === "browse") {
      if (inst?.loader?.type === "vanilla" && (browseFilter() === "mod" || browseFilter() === "shader")) {
        return null;
      }
      const list = displayBrowseResults();
      if (list.length === 0) return null;
      const chosen =
        (key && key.startsWith("browse:")
          ? list.find((m) => m.project_id === key.slice(7))
          : undefined) || list[0];
      const cat = resolveItemCategory(chosen, inst?.loader?.type, browseFilter());
      const installedMod = instanceMods().find((m: any) => m.project_id === chosen.project_id);
      const compat = checkModCompatibility(chosen, inst?.game_version || "", inst?.loader?.type || "", cat);
      return {
        kind: "mod",
        mod: chosen,
        source: modSource(),
        category: cat,
        loaders: extractLoaders(chosen.categories),
        installedMod,
        compatible: compat,
        incompatibleReason: compat ? undefined : "No matching build",
        update: installedMod ? modUpdates().get(chosen.project_id) : undefined,
      };
    }

    if (tab === "favorites") {
      const list = pagedFavorites();
      if (list.length === 0) return null;
      const chosen =
        (key && key.startsWith("fav:")
          ? list.find((f) => f.id === key.slice(4))
          : undefined) || list[0];
      const compat = checkFavCompatibility(chosen);
      const installedMod = instanceMods().find((m: any) => m.project_id === chosen.project_id);
      return {
        kind: "mod",
        mod: favToModHit(chosen),
        source: chosen.platform as "modrinth" | "curseforge",
        category: chosen.category,
        loaders: chosen.loaders || [],
        installedMod,
        compatible: compat.compatible,
        incompatibleReason: compat.reason,
        update: installedMod ? modUpdates().get(chosen.project_id) : undefined,
      };
    }

    return null;
  });

  const activeInspectKey = createMemo<string | null>(() => {
    const cur = inspectedContent();
    if (!cur) return null;
    if (cur.kind === "companion") return "companion";
    if (cur.kind === "local") return `inst:${cur.installedMod.id}`;
    const tab = contentTab();
    if (tab === "installed" && cur.installedMod) return `inst:${cur.installedMod.id}`;
    if (tab === "browse") return `browse:${cur.mod.project_id}`;
    if (tab === "favorites") return `fav:${cur.source}:${cur.mod.project_id}`;
    return null;
  });

  return (
    <div class={`screen-enter instance-screen ${mainTab() === "logs" ? "instance-screen--logs" : ""}`}>
      <Show when={instance()} fallback={
        <div style="text-align:center;color:var(--muted);padding:40px;font-size:var(--fs-sm)">
          <div style="margin-bottom:8px">No instance selected.</div>
          <button class="btn btn--subtle" onClick={() => setActiveScreen("home")}>
            <IconArrowLeft />
            <span>Go to Home</span>
          </button>
        </div>
      }>
      {/* ═══ SLIM UNIFIED TOP HEADER (MATCHES LIBRARY & SETTINGS) ═══ */}
      <header class="inst-top-header">
        <div class="inst-top-left">
          <button class="inst-top-back tip-below tip-left" onClick={() => setActiveScreen("library")} data-tip="Back to library" aria-label="Back to library">
            <IconArrowLeft />
          </button>
          <div class={`inst-top-thumb ${loaderBannerColor(instance()?.loader?.type || "vanilla")}`}>
            <Show when={resolveAssetUrl(instance()?.icon)} fallback={
              <span class="inst-identity-thumb-letter">{(instance()?.name || "?").trim().charAt(0).toUpperCase() || "?"}</span>
            }>
              <img
                src={resolveAssetUrl(instance()?.icon)!}
                alt=""
                draggable={false}
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                }}
              />
            </Show>
          </div>
          <span class="inst-top-title">{instance()?.name}</span>
          <span class="inst-top-pill">
            {instance()?.loader.type && instance()!.loader.type !== "vanilla"
              ? `${loaderLabel(instance()!.loader.type)} ${instance()?.game_version}`
              : `Vanilla ${instance()?.game_version}`}
          </span>
          <Show when={(instance()?.total_play_seconds ?? 0) > 0}>
            <span
              class="inst-top-pill inst-top-pill--playtime tip-below"
              data-tip={
                instance()?.last_played
                  ? `Playtime · Last played ${formatLastPlayed(instance()?.last_played)}`
                  : "Total playtime on this instance"
              }
            >
              <IconClock />
              <span>{formatPlaytime(instance()!.total_play_seconds)}</span>
            </span>
          </Show>
          <Show when={(instance()?.source_platforms || []).length > 0}>
            <Show
              when={instance()?.source_platforms[0] === "curseforge"}
              fallback={
                <span class="inst-rail-meta-ico inst-rail-meta-ico--mr tip-below" data-tip="Modrinth"><IconModrinth /></span>
              }
            >
              <span class="inst-rail-meta-ico inst-rail-meta-ico--cf tip-below" data-tip="CurseForge"><IconCurseForge /></span>
            </Show>
          </Show>
          <Show when={instance()?.ingame_cape_supported}>
            <span class="inst-rail-meta-ico inst-rail-meta-ico--companion tip-below" data-tip="Companion mod">
              <img src={currentThemeLogo()} alt="Vermeil" draggable={false} />
            </span>
          </Show>
        </div>

        <nav class="inst-top-nav" aria-label="Instance sections">
          <button
            class={`inst-top-tab ${mainTab() === "content" ? "active" : ""}`}
            onClick={() => { setMainTab("content"); setInitialInstanceTab("content"); }}
          >
            <span>Content</span>
            <Show when={(instance()?.mod_count ?? 0) > 0}>
              <span class="inst-top-tab-count">{instance()?.mod_count}</span>
            </Show>
          </button>
          <button
            class={`inst-top-tab ${mainTab() === "files" ? "active" : ""}`}
            onClick={() => { setMainTab("files"); setInitialInstanceTab("files"); }}
          >
            <span>Files</span>
          </button>
          <button
            class={`inst-top-tab ${mainTab() === "worlds" ? "active" : ""}`}
            onClick={() => { setMainTab("worlds"); setInitialInstanceTab("worlds"); }}
          >
            <span>Worlds</span>
            <Show when={worlds().length > 0}>
              <span class="inst-top-tab-count">{worlds().length}</span>
            </Show>
          </button>
          <button
            class={`inst-top-tab ${mainTab() === "logs" ? "active" : ""}`}
            onClick={() => { setMainTab("logs"); setInitialInstanceTab("logs"); }}
          >
            <span>Logs</span>
            <Show when={isGameRunningThis()}>
              <span class="inst-rail-live-dot" aria-label="Running" />
            </Show>
          </button>
          <button
            class={`inst-top-tab ${mainTab() === "settings" ? "active" : ""}`}
            onClick={() => { setMainTab("settings"); setInitialInstanceTab("settings"); }}
          >
            <span>Settings</span>
          </button>
        </nav>

        <div class="inst-top-right">
          <div class="inst-switcher-wrap" ref={switcherRef}>
            <button
              class={`inst-top-icon-btn tip-below tip-right ${switcherOpen() ? "active" : ""}`}
              onClick={() => setSwitcherOpen(!switcherOpen())}
              data-tip={switcherOpen() ? undefined : "Switch instance"}
              aria-label="Switch active instance"
            >
              <IconLayers />
            </button>
            <Show when={switcherOpen()}>
              <div class="inst-switcher-menu">
                <For each={instances()}>
                  {(inst) => (
                    <div
                      class={`inst-switcher-item ${inst.id === activeInstanceId() ? "active" : ""}`}
                      onClick={() => {
                        setActiveInstanceId(inst.id);
                        setSwitcherOpen(false);
                      }}
                    >
                      <span class="inst-switcher-name">{inst.name}</span>
                      <span class="inst-switcher-badge">{inst.loader.type} · {inst.game_version}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
          <button
            class={`inst-top-icon-btn tip-below tip-right ${shareCopied() ? "active" : ""}`}
            disabled={exportingShare()}
            onClick={async () => {
              const inst = instance();
              if (!inst || exportingShare()) return;
              setExportingShare(true);
              try {
                const res = await exportShareCode(inst.id);
                await navigator.clipboard.writeText(res.code);
                setShareCopied(true);
                if (shareCopiedTimer !== undefined) window.clearTimeout(shareCopiedTimer);
                shareCopiedTimer = window.setTimeout(() => setShareCopied(false), 1600);
                const ttlMins = res.expires_in_seconds
                  ? Math.max(1, Math.round(res.expires_in_seconds / 60))
                  : 15;
                const skipped = res.skipped_local_count ?? 0;
                const skippedNote = skipped > 0
                  ? ` (${skipped} local custom ${skipped === 1 ? "mod" : "mods"} not included)`
                  : "";
                showToast({
                  title: "Share Code Copied",
                  message: res.is_cloud
                    ? `Copied ${ttlMins}-minute share code (${res.code}) for "${inst.name}" to clipboard.${skippedNote}`
                    : `Copied offline share code for "${inst.name}" (${res.code.length} chars) to clipboard.${skippedNote}`,
                  type: "success",
                });
              } catch (e: any) {
                showToast({
                  title: "Failed to Copy Share Code",
                  message: typeof e === "string" ? e : e?.message || "Could not generate share code",
                  type: "error",
                });
              } finally {
                setExportingShare(false);
              }
            }}
            data-tip={exportingShare() ? "Generating share code..." : shareCopied() ? "Copied!" : "Copy share code"}
            aria-label="Copy instance share code"
          >
            <Show
              when={!exportingShare()}
              fallback={<span class="spin-icon"><IconReload /></span>}
            >
              <Show when={!shareCopied()} fallback={<IconCheck />}>
                <IconShare2 />
              </Show>
            </Show>
          </button>
          <button
            class={`inst-top-icon-btn tip-below tip-right ${pinnedInstanceIds().includes(instance()?.id ?? "") ? "active" : ""}`}
            onClick={() => {
              const inst = instance();
              if (inst) togglePinInstance(inst.id, inst.name);
            }}
            data-tip={pinnedInstanceIds().includes(instance()?.id ?? "") ? "Unpin instance" : "Pin instance"}
            aria-label="Toggle pin"
          >
            <IconPin />
          </button>
          <button
            class="inst-top-icon-btn tip-below tip-right"
            onClick={() => { if (instance()) openInstanceFolder(instance()!.id); }}
            data-tip="Open folder"
            aria-label="Open instance folder"
          >
            <IconFolderOpen />
          </button>
          <button
            class={`inst-header-play-btn ${isGameRunningThis() ? "btn--stop" : "btn--play"} ${isCurrentInstanceInstalling() ? "btn--disabled" : ""}`}
            onClick={handlePlayOrStop}
            aria-label={isLaunchingThis() ? "Cancel launch" : isGameRunningThis() ? "Stop running game" : "Launch instance"}
          >
            <Show when={isLaunchingThis()}>
              <span class="spin-icon"><IconReload /></span>
              <span>Launching...</span>
            </Show>
            <Show when={!isLaunchingThis()}>
              <Show when={isGameRunningThis()} fallback={
                <Show when={isCurrentInstanceInstalling()} fallback={
                  <>
                    <IconPlay />
                    <span>Play</span>
                  </>
                }>
                  <>
                    <IconDownload />
                    <span>Installing...</span>
                  </>
                </Show>
              }>
                <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>
                <span>Stop</span>
              </Show>
            </Show>
          </button>
        </div>
      </header>

      {/* ═══ FULL-WIDTH STUDIO CANVAS ═══ */}
      <div class={`inst-studio-canvas inst-studio-canvas--${mainTab()}`}>

      {/* ═══ INSTANCE SETTINGS TAB (CLEAN CENTERED DOCUMENT STACK) ═══ */}
      <Show when={mainTab() === "settings"}>
        <div class="inst-settings-stack">
          {/* Section 1: Identity & Profile */}
          <div class="card-gamemode-section">
            <div class="card-section-header">
              <div class="bento-card-title">
                <IconPackage />
                <span>Identity & Profile</span>
              </div>
              <span class="bento-badge">PROFILE</span>
            </div>
            <div class="card-section-body">
              <div class="setting-card-stack">
                {/* Row 1: Instance Name */}
                <div class="setting-row">
                  <div class="setting-info">
                    <span class="setting-name">Instance name</span>
                    <span class="setting-desc">Display name shown in Library and quick-launch menus</span>
                  </div>
                  <div class="setting-control" style="display:flex;gap:8px;align-items:center">
                    <input
                      type="text"
                      class="field-control field-control--text"
                      style="width:230px;font-weight:600"
                      value={nameDraft()}
                      onInput={(e) => setNameDraft(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          handleSaveName();
                          e.currentTarget.blur();
                        }
                        if (e.key === "Escape") {
                          setNameDraft(instance()?.name ?? "");
                          e.currentTarget.blur();
                        }
                      }}
                      placeholder="Instance name"
                    />
                    <button
                      class="btn btn--primary"
                      style="height:var(--control-height-md);align-self:stretch"
                      disabled={renaming() || !nameDraft().trim() || nameDraft().trim() === instance()?.name}
                      onClick={handleSaveName}
                    >
                      {renaming() ? "Saving..." : "Save"}
                    </button>
                  </div>
                </div>

                {/* Row 2: Instance Icon */}
                <div class="setting-row">
                  <div style="display:flex;gap:12px;align-items:center;flex:1;min-width:0">
                    <div class="instance-icon-preview">
                      <Show
                        when={resolveAssetUrl(instance()?.icon)}
                        fallback={<span class="instance-icon-placeholder">{(instance()?.name ?? "?").trim().charAt(0).toUpperCase() || "?"}</span>}
                      >
                        <img
                          src={resolveAssetUrl(instance()?.icon)!}
                          alt=""
                          draggable={false}
                          onError={(e) => {
                            e.currentTarget.style.display = "none";
                          }}
                        />
                      </Show>
                    </div>
                    <div class="setting-info">
                      <span class="setting-name">Instance icon</span>
                      <span class="setting-desc">Custom PNG, JPG, or WebP graphic for cards and rail</span>
                    </div>
                  </div>
                  <div class="setting-control" style="display:flex;gap:8px;align-items:center">
                    <button
                      class="btn btn--sm"
                      onClick={async () => {
                        const inst = instance();
                        if (!inst) return;
                        const picked = await openDialog({
                          multiple: false,
                          directory: false,
                          filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp", "gif"] }],
                        });
                        if (!picked || typeof picked !== "string") return;
                        try {
                          await setInstanceIcon(inst.id, picked);
                          await refetchInstances();
                          showToast({ title: "Icon updated", message: "", type: "success", autoCloseMs: 2000 });
                        } catch (e) {
                          showToast({ title: "Couldn't set icon", message: String(e), type: "error" });
                        }
                      }}
                    >
                      Change icon
                    </button>
                    <Show when={instance() && instance()!.icon !== "cube"}>
                      <button
                        class="btn btn--ghost btn--sm"
                        onClick={async () => {
                          const inst = instance();
                          if (!inst) return;
                          try {
                            await clearInstanceIcon(inst.id);
                            await refetchInstances();
                            showToast({ title: "Icon reset", message: "", type: "info", autoCloseMs: 2000 });
                          } catch (e) {
                            showToast({ title: "Couldn't reset icon", message: String(e), type: "error" });
                          }
                        }}
                      >
                        Reset
                      </button>
                    </Show>
                  </div>
                </div>

                {/* Row 3: Mod Loader */}
                <div class="setting-row">
                  <div class="setting-info">
                    <div style="display:flex;align-items:center;gap:8px">
                      <span class="setting-name">Mod loader</span>
                      <span class={`badge badge--loader ${loaderBadgeClass(instance()?.loader?.type || "")}`}>
                        {loaderLabel(instance()?.loader?.type || "")} {instance()?.loader?.version || ""}
                      </span>
                    </div>
                    <span class="setting-desc">Switch loaders or update the active loader build</span>
                  </div>
                  <div class="setting-control">
                    <button
                      class="btn btn--sm"
                      disabled={gameRunning()}
                      onClick={() => {
                        const inst = instance();
                        if (inst) openChangeLoaderModal(inst.id);
                      }}
                      data-tip={gameRunning() ? "Game is running" : undefined}
                    >
                      <IconShuffle /> Change loader
                    </button>
                  </div>
                </div>

                {/* Row 4: Installation Details & Folder */}
                <div class="setting-row">
                  <div class="setting-info">
                    <span class="setting-name">Installation directory</span>
                    <span class="setting-desc">
                      Minecraft {instance()?.game_version} · {instance()?.mod_count || 0} {(instance()?.mod_count || 0) === 1 ? "mod" : "mods"} installed
                      <Show when={(instance()?.total_play_seconds ?? 0) > 0}>
                        {` · ${formatPlaytime(instance()!.total_play_seconds)} played`}
                      </Show>
                    </span>
                  </div>
                  <div class="setting-control">
                    <button
                      class="btn btn--sm"
                      onClick={() => {
                        const inst = instance();
                        if (inst) openInstanceFolder(inst.id);
                      }}
                    >
                      <IconFolderOpen /> Open folder
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Section 2: Memory Allocation */}
          <div class="card-gamemode-section">
            <div class="card-section-header">
              <div class="bento-card-title">
                <IconCpu />
                <span>Memory Allocation</span>
              </div>
              <span class="bento-badge">MEMORY</span>
            </div>
            <div class="card-section-body">
              <div class="setting-card-stack">
                {/* Automatic toggle row */}
                <div
                  class="setting-row setting-row--clickable"
                  onClick={() => toggleAdaptive()}
                >
                  <div class="setting-info">
                    <span class="setting-name">Automatic memory allocation</span>
                    <span class="setting-desc">Dynamically calibrate heap RAM from installed mods and system memory</span>
                  </div>
                  <div class="setting-control">
                    <TactileSwitch
                      checked={isAdaptive()}
                      onChange={toggleAdaptive}
                      aria-label="Automatic memory allocation"
                    />
                  </div>
                </div>

                {/* Dynamic Allocated Display OR Manual Slider */}
                <Show
                  when={isAdaptive()}
                  fallback={
                    <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:10px">
                      <div class="setting-info">
                        <span class="setting-name">Custom memory limit</span>
                        <span class="setting-desc">Explicit maximum heap RAM passed via -Xmx</span>
                      </div>
                      <div>
                        <input
                          type="range"
                          class="slider"
                          min={512}
                          max={manualMax()}
                          step={256}
                          value={memoryValue()}
                          style={`--slider-pct: ${((memoryValue() - 512) / (manualMax() - 512)) * 100}%`}
                          onInput={(e) => {
                            const inst = instance();
                            if (!inst) return;
                            const snapped = Math.max(512, Math.round(parseInt(e.currentTarget.value) / 256) * 256);
                            e.currentTarget.style.setProperty("--slider-pct", `${((snapped - 512) / (manualMax() - 512)) * 100}%`);
                            setMemoryDraft(snapped);
                            commitMemory(inst.id, snapped);
                          }}
                        />
                        <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--muted);margin-top:4px">
                          <span>512 MB</span>
                          <span style="color:var(--accent);font-weight:700;font-size:13px">{(memoryValue() / 1024).toFixed(1).replace('.0', '')} GB</span>
                          <span>{Math.round(manualMax() / 1024)} GB</span>
                        </div>
                        <div style={`font-size:11px;font-weight:600;margin-top:6px;color:${memoryHint(memoryValue()).color}`}>
                          {memoryHint(memoryValue()).text}
                        </div>
                      </div>
                    </div>
                  }
                >
                  <div class="setting-row mem-telemetry-plate" style="flex-direction:column;align-items:stretch;gap:12px">
                    <Show when={effectiveMemory()} fallback={<div class="setting-info"><span class="setting-name">Calculating footprint...</span></div>}>
                      {(em) => (
                        <>
                          <div class="mem-telemetry-header">
                            <div class="mem-telemetry-info">
                              <span class="mem-telemetry-title">Adaptive Memory Footprint</span>
                              <span class="mem-telemetry-desc">Calculated from active mods, loader overhead, and system headroom</span>
                            </div>
                            <div class="mem-hero-stat">
                              <div class="mem-hero-val">
                                {formatMemGb(em().value_mb)}
                              </div>
                              <Show when={em().capped}>
                                <span class="mem-status-badge mem-status-badge--capped">
                                  <IconAlertTriangle /> CAPPED
                                </span>
                                <span class="mem-hero-sub">
                                  Pack suggests {formatMemGb(em().target_mb)}
                                </span>
                              </Show>
                              <Show when={!em().capped && em().value_mb > em().target_mb}>
                                <span class="mem-status-badge mem-status-badge--floor">
                                  <IconBolt /> MIN FLOOR
                                </span>
                                <span class="mem-hero-sub">
                                  Raised to {formatMemGb(em().min_mb)} floor
                                </span>
                              </Show>
                              <Show when={!em().capped && em().value_mb <= em().target_mb}>
                                <span class="mem-status-badge mem-status-badge--optimal">
                                  <IconCheck /> OPTIMAL
                                </span>
                                <span class="mem-hero-sub">
                                  Calibrated for current mod stack
                                </span>
                              </Show>
                            </div>
                          </div>

                          <div class="mem-budget-bar">
                            <For each={em().breakdown}>
                              {(row) => {
                                const cat = getBreakdownCategory(row.label);
                                const pct = Math.max(3, (row.value_mb / Math.max(1, em().target_mb)) * 100);
                                return (
                                  <div
                                    class={`mem-budget-seg mem-budget-seg--${cat.cls}`}
                                    style={{ width: `${pct}%` }}
                                    data-tip={`${row.label} · ${formatBreakdownGb(row.value_mb)}`}
                                  />
                                );
                              }}
                            </For>
                          </div>

                          <div class="mem-breakdown-grid">
                            <For each={em().breakdown}>
                              {(row) => {
                                const cat = getBreakdownCategory(row.label);
                                return (
                                  <div class="mem-grid-cell">
                                    <div class="mem-cell-left">
                                      <span class={`mem-cell-badge mem-cell-badge--${cat.cls}`}>[{cat.tag}]</span>
                                      <span class="mem-cell-label">{row.label}</span>
                                    </div>
                                    <span class="mem-cell-val">{formatBreakdownGb(row.value_mb)}</span>
                                  </div>
                                );
                              }}
                            </For>
                          </div>

                          <div class="mem-footer-banner">
                            <div style="display:flex;align-items:center">
                              <span class="mem-footer-label">Calculated Pack Target:</span>
                              <span class="mem-footer-hint">(256 MB blocks · 10 GB ceiling)</span>
                            </div>
                            <span class="mem-footer-val">{formatMemGb(em().target_mb)}</span>
                          </div>
                        </>
                      )}
                    </Show>
                  </div>
                </Show>
              </div>
            </div>
          </div>

          {/* Section 3: Java & JVM Arguments */}
          <div class="card-gamemode-section">
            <div class="card-section-header">
              <div class="bento-card-title">
                <IconCoffee />
                <span>Java & JVM Arguments</span>
              </div>
              <span class="bento-badge">RUNTIME</span>
            </div>
            <div class="card-section-body">
              <div class="java-args-panel">
                <div class="java-args-panel-header" style="display:flex;align-items:center;gap:8px">
                  <span>JVM flags (one per line · space = new line)</span>
                  <span style="margin-left:auto;display:flex;align-items:center;gap:6px;text-transform:none;letter-spacing:0;font-weight:500;font-size:var(--fs-2xs);color:var(--muted)">
                    <span>Preset:</span>
                    <strong style="color:var(--text);font-weight:600">{presetLabel(globalPreset())}</strong>
                    <Show when={!isCurrentlyPreset()}>
                      <span style="color:var(--accent);font-weight:600">· custom</span>
                    </Show>
                  </span>
                </div>
                <div class="code-editor">
                  <div class="code-editor-gutter" ref={(el) => (gutterRef = el)}>
                    <For each={lineNumbers()}>
                      {(n) => <span>{n}</span>}
                    </For>
                  </div>
                  <textarea
                    class="code-editor-input"
                    spellcheck={false}
                    placeholder={"Flags from your GC preset will appear here.\nEdit freely — these are what's passed at launch."}
                    value={extraArgsText()}
                    onInput={(e) => setExtraArgsText(e.currentTarget.value)}
                    onKeyDown={handleArgsKeyDown}
                    onBlur={handleArgsBlur}
                    onScroll={(e) => {
                      if (gutterRef) gutterRef.scrollTop = e.currentTarget.scrollTop;
                    }}
                  />
                </div>
              </div>
              <div class="card-section-hint">
                Pre-filled from your client GC preset. Heap memory (-Xmx/-Xms) is managed automatically by Memory Allocation above.
              </div>
            </div>
          </div>

          {/* Section 4: Maintenance & Lifecycle (2-Column Balanced Row) */}
          <div class="card-gamemode-section">
            <div class="card-section-header">
              <div class="bento-card-title">
                <IconSliders />
                <span>Maintenance & Lifecycle</span>
              </div>
              <span class="bento-badge">LIFECYCLE</span>
            </div>
            <div class="card-section-body">
              <div class="inst-lifecycle-grid">
                {/* Clone Instance Row */}
                <div class="setting-row">
                  <div class="setting-info">
                    <span class="setting-name">Clone instance</span>
                    <span class="setting-desc">Create an exact duplicate with all mods, configs, and worlds.</span>
                  </div>
                  <div class="setting-control">
                    <button
                      class="btn btn--primary btn--sm"
                      disabled={cloning()}
                      onClick={async () => {
                        const inst = instance();
                        if (!inst) return;
                        setCloning(true);
                        try {
                          const cloned = await cloneInstance(inst.id);
                          await refetchInstances();
                          showToast({
                            title: "Instance cloned",
                            message: `Created "${cloned.name}".`,
                            type: "success",
                            autoCloseMs: 3500,
                          });
                        } catch (e: any) {
                          showToast({
                            title: "Clone failed",
                            message: typeof e === "string" ? e : (e as Error).message ?? "Unknown error",
                            type: "error",
                            autoCloseMs: 6000,
                          });
                        } finally {
                          setCloning(false);
                        }
                      }}
                    >
                      {cloning() ? "Cloning..." : "Clone"}
                    </button>
                  </div>
                </div>

                {/* Danger Row: Delete Instance (Clean Obsidian Studio — no left border accent) */}
                <div class="setting-row setting-row--danger">
                  <div class="setting-info">
                    <span class="setting-name" style="color:var(--danger)">Delete instance</span>
                    <span class="setting-desc">Permanently remove this instance, including all mods, configs, saves, and screenshots.</span>
                  </div>
                  <div class="setting-control">
                    <Show when={!deleteConfirm()} fallback={
                      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end">
                        <input
                          class="field-control field-control--text"
                          style="max-width:130px;border-color:var(--danger)"
                          placeholder="Type Confirm"
                          onInput={(e) => setDeleteCountdown(e.currentTarget.value === "Confirm" ? 0 : 1)}
                        />
                        <button
                          class="btn btn--danger btn--sm"
                          disabled={deleteCountdown() !== 0}
                          onClick={async () => {
                            const inst = instance();
                            if (!inst) return;
                            await deleteInstance(inst.id);
                            await refetchInstances();
                            refreshPinnedInstanceIds().catch(() => {});
                            setActiveScreen("library");
                          }}
                        >
                          Delete
                        </button>
                        <button class="btn btn--ghost btn--sm" onClick={() => setDeleteConfirm(false)}>Cancel</button>
                      </div>
                    }>
                      <button
                        class="btn btn--danger btn--sm"
                        onClick={async () => {
                          const settings = await getSettings();
                          if (settings.force_delete) {
                            const inst = instance();
                            if (!inst) return;
                            await deleteInstance(inst.id);
                            await refetchInstances();
                            refreshPinnedInstanceIds().catch(() => {});
                            setActiveScreen("library");
                          } else {
                            setDeleteConfirm(true);
                            setDeleteCountdown(1);
                          }
                        }}
                      >
                        Delete Instance
                      </button>
                    </Show>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </Show>

      {/* ═══ CONTENT TAB (LEDGER + LIVE INSPECTOR WORKBENCH) ═══ */}
      <Show when={mainTab() === "content"}>
        <div class="inst-content-workbench">
          <div class="inst-ledger-col">
          {/* Controls Deck: Mode Toggle + Search + Category Pill Strip */}
          <div class="inst-content-sticky-deck">
            <div class="inst-unified-toolbar">
              <div class="inst-toolbar-left">
                {/* Mode Segmented Toggle: Installed vs Browse vs Favorites */}
                <div class="inst-mode-segmented">
                  <button class={`inst-mode-tab ${contentTab() === "installed" ? "active" : ""}`} onClick={() => { setContentTab("installed"); refetchInstances(); refetchDetail(); }}>
                    <span>Installed</span>
                    <Show when={(instance()?.mod_count ?? 0) > 0}>
                      <span class="inst-mode-count">{instance()?.mod_count}</span>
                    </Show>
                  </button>
                  <button class={`inst-mode-tab ${contentTab() === "browse" ? "active" : ""}`} onClick={() => setContentTab("browse")}>
                    <span>Browse</span>
                  </button>
                  <button
                    class={`inst-mode-tab inst-mode-tab-fav tip-below ${contentTab() === "favorites" ? "active" : ""}`}
                    data-tip="Favorites"
                    aria-label="Favorites"
                    onClick={() => setContentTab("favorites")}
                  >
                    <IconHeart filled={contentTab() === "favorites"} />
                    <Show when={instanceFavorites().length > 0}>
                      <span class="inst-mode-count">{instanceFavorites().length}</span>
                    </Show>
                  </button>
                </div>

                <Show when={contentTab() === "installed"}>
                  <div class="inst-search-input-wrap">
                    <span class="inst-search-icon"><IconSearch /></span>
                    <input
                      class="field-control inst-search-input"
                      placeholder="Filter installed..."
                      value={installedSearch()}
                      onInput={(e) => setInstalledSearch(e.currentTarget.value)}
                    />
                    <Show when={installedSearch().length > 0}>
                      <button class="inst-search-clear tip-below" onClick={() => setInstalledSearch("")} data-tip="Clear search" aria-label="Clear search">
                        <IconX />
                      </button>
                    </Show>
                  </div>
                </Show>

                <Show when={contentTab() === "browse"}>
                  <div class="inst-search-input-wrap inst-search-input-wrap--source">
                    <span class="inst-search-icon"><IconSearch /></span>
                    <input
                      class="field-control inst-search-input"
                      placeholder={modSource() === "modrinth" ? "Search Modrinth..." : "Search CurseForge..."}
                      value={searchQuery()}
                      onInput={(e) => handleSearch(e.currentTarget.value)}
                    />
                    <Show when={searchQuery().length > 0}>
                      <button class="inst-search-clear tip-below" onClick={() => handleSearch("")} data-tip="Clear search" aria-label="Clear search">
                        <IconX />
                      </button>
                    </Show>
                    <button
                      type="button"
                      class={`inst-source-inline-btn ${modSource() === "modrinth" ? "mr" : "cf"} tip-below`}
                      onClick={handleSourceToggle}
                      data-tip={modSource() === "modrinth" ? "Switch to CurseForge" : "Switch to Modrinth"}
                    >
                      <Show when={modSource() === "modrinth"} fallback={<><IconCurseForge /><span>CurseForge</span></>}>
                        <><IconModrinth /><span>Modrinth</span></>
                      </Show>
                    </button>
                  </div>
                </Show>

                <Show when={contentTab() === "favorites"}>
                  <div class="inst-search-input-wrap">
                    <span class="inst-search-icon"><IconSearch /></span>
                    <input
                      class="field-control inst-search-input"
                      placeholder="Filter favorites..."
                      value={favoritesSearch()}
                      onInput={(e) => setFavoritesSearch(e.currentTarget.value)}
                    />
                    <Show when={favoritesSearch().length > 0}>
                      <button class="inst-search-clear tip-below" onClick={() => setFavoritesSearch("")} data-tip="Clear search" aria-label="Clear search">
                        <IconX />
                      </button>
                    </Show>
                  </div>
                </Show>
              </div>

              <div class="inst-toolbar-right">
                <Show when={contentTab() === "installed"}>
                  <Dropdown
                    prefix="Sort: "
                    value={installedSort()}
                    options={[
                      { value: "newest", label: "Newest first" },
                      { value: "oldest", label: "Oldest first" },
                    ]}
                    onChange={(val) => setInstalledSort(val as "newest" | "oldest")}
                    width="155px"
                  />
                  <button
                    class="btn inst-panel-btn inst-action-btn"
                    disabled={checkingUpdates() || ((instance()?.mod_count ?? 0) === 0 && !instance()?.ingame_cape_supported)}
                    onClick={() => refreshUpdates(true)}
                  >
                    <span class={checkingUpdates() ? "spin-icon" : ""}>
                      <IconRefresh />
                    </span>
                    <span>{checkingUpdates() ? "Checking..." : "Updates"}</span>
                  </button>
                  <Show when={totalUpdateCount() > 0}>
                    <button
                      class="btn inst-panel-btn inst-action-btn btn--success tip-below"
                      onClick={handleUpdateAll}
                      data-tip={`Update all ${totalUpdateCount()} available updates`}
                    >
                      <IconArrowUp />
                      <span>Update All ({totalUpdateCount()})</span>
                    </button>
                  </Show>
                  <button
                    type="button"
                    class={`btn inst-panel-btn inst-trash-btn tip-below ${installedSelectMode() ? "active" : ""}`}
                    data-tip={installedSelectMode() ? "Cancel" : "Select to delete"}
                    disabled={(() => {
                      const mods = instanceMods();
                      if (installedFilter() === "updates") return modUpdates().size === 0;
                      if (installedFilter() === "all") return mods.length === 0;
                      return mods.filter((m: any) => resolveItemCategory(m, instance()?.loader?.type) === installedFilter()).length === 0;
                    })()}
                    onClick={() => {
                      const next = !installedSelectMode();
                      setInstalledSelectMode(next);
                      setSelectedInstalled(new Set<string>());
                    }}
                  >
                    <Show when={installedSelectMode()} fallback={<IconTrash />}>
                      <IconX />
                    </Show>
                  </button>
                </Show>

                <Show when={contentTab() === "browse"}>
                  <Show when={!(instance()?.loader?.type === "vanilla" && (browseFilter() === "mod" || browseFilter() === "shader"))}>
                    <Dropdown
                      prefix="Version: "
                      value={browseVersion()}
                      options={browseVersionOptions()}
                      onChange={handleBrowseVersionChange}
                      searchable={true}
                      searchPlaceholder="Search versions..."
                      width="140px"
                    />
                    <Dropdown prefix="Sort: " value={sortBy()} options={SORT_OPTIONS} onChange={handleSortChange} width="146px" />
                  </Show>
                  <button
                    class={`btn inst-panel-btn inst-action-btn ${selectMode() ? "active" : ""}`}
                    onClick={() => { setSelectMode(!selectMode()); if (selectMode()) setSelectedItems(new Map()); }}
                  >
                    {selectMode() ? `Cancel (${selectedItems().size})` : "Select"}
                  </button>
                </Show>

                <Show when={contentTab() === "favorites"}>
                  <Dropdown
                    prefix="Sort: "
                    value={favoritesSort()}
                    options={[
                      { value: "newest", label: "Recently added" },
                      { value: "name", label: "Alphabetical" },
                    ]}
                    onChange={(val) => setFavoritesSort(val as "newest" | "name")}
                    width="156px"
                  />
                </Show>
              </div>
            </div>

            {/* Category Navigation: pure text links with active underline directly above content cards */}
            <Show when={contentTab() === "installed"}>
              <div class="inst-category-nav inst-category-nav--installed">
                <div class="inst-category-links">
                  <button class={`inst-category-item ${installedFilter() === "all" ? "active" : ""}`} onClick={() => setInstalledFilter("all")}>All</button>
                  <button class={`inst-category-item ${installedFilter() === "mod" ? "active" : ""}`} onClick={() => setInstalledFilter("mod")}>Mods</button>
                  <button class={`inst-category-item ${installedFilter() === "resourcepack" ? "active" : ""}`} onClick={() => setInstalledFilter("resourcepack")}>Resources</button>
                  <button class={`inst-category-item ${installedFilter() === "shader" ? "active" : ""}`} onClick={() => setInstalledFilter("shader")}>Shaders</button>
                  <button class={`inst-category-item ${installedFilter() === "datapack" ? "active" : ""}`} onClick={() => setInstalledFilter("datapack")}>Datapacks</button>
                  <Show when={totalUpdateCount() > 0}>
                    <button
                      class={`inst-category-item inst-category-item--updates ${installedFilter() === "updates" ? "active" : ""}`}
                      onClick={() => { setInstalledFilter("updates"); setInstalledPage(1); }}
                    >
                      Updates ({totalUpdateCount()})
                    </button>
                  </Show>
                </div>
                <div class="inst-category-count-wrap">
                  <span class="inst-count-text">
                    <strong class="inst-count-bold">{installedSearch().trim() ? totalInstalledCount() : installedActiveCount()}</strong> {installedFilter() === "updates" ? "updates available" : installedSearch().trim() ? "found" : "installed"}
                  </span>
                </div>
              </div>
            </Show>

            <Show when={contentTab() === "browse"}>
              <div class="inst-category-nav inst-category-nav--browse">
                <div class="inst-category-links">
                  <button class={`inst-category-item ${browseFilter() === "all" ? "active" : ""}`} onClick={() => setBrowseFilter("all")}>All</button>
                  <button class={`inst-category-item ${browseFilter() === "mod" ? "active" : ""}`} onClick={() => setBrowseFilter("mod")}>
                    Mods
                    <Show when={instance()?.loader?.type === "vanilla"}>
                      <span class="category-unsupported-tag">unsupported</span>
                    </Show>
                  </button>
                  <button class={`inst-category-item ${browseFilter() === "resourcepack" ? "active" : ""}`} onClick={() => setBrowseFilter("resourcepack")}>Resources</button>
                  <button class={`inst-category-item ${browseFilter() === "shader" ? "active" : ""}`} onClick={() => setBrowseFilter("shader")}>
                    Shaders
                    <Show when={instance()?.loader?.type === "vanilla"}>
                      <span class="category-unsupported-tag">unsupported</span>
                    </Show>
                  </button>
                  <button class={`inst-category-item ${browseFilter() === "datapack" ? "active" : ""}`} onClick={() => setBrowseFilter("datapack")}>Datapacks</button>
                </div>
                <div class="inst-category-count-wrap">
                  <Show when={searching()}>
                    <span class="inst-count-text">Searching...</span>
                  </Show>
                  <Show when={!searching() && totalHits() > 0 && !(instance()?.loader?.type === "vanilla" && (browseFilter() === "mod" || browseFilter() === "shader"))}>
                    <span class="inst-count-text">
                      <strong class="inst-count-bold">
                        {modSource() === "curseforge" && totalHits() >= 10000 ? "10,000+" : totalHits().toLocaleString()}
                      </strong> results
                    </span>
                  </Show>
                </div>
              </div>
            </Show>

            <Show when={contentTab() === "favorites"}>
              <div class="inst-category-nav inst-category-nav--favorites">
                <div class="inst-category-links">
                  <button class={`inst-category-item ${favoritesFilter() === "all" ? "active" : ""}`} onClick={() => setFavoritesFilter("all")}>All</button>
                  <button class={`inst-category-item ${favoritesFilter() === "mod" ? "active" : ""}`} onClick={() => setFavoritesFilter("mod")}>Mods</button>
                  <button class={`inst-category-item ${favoritesFilter() === "resourcepack" ? "active" : ""}`} onClick={() => setFavoritesFilter("resourcepack")}>Resources</button>
                  <button class={`inst-category-item ${favoritesFilter() === "shader" ? "active" : ""}`} onClick={() => setFavoritesFilter("shader")}>Shaders</button>
                  <button class={`inst-category-item ${favoritesFilter() === "datapack" ? "active" : ""}`} onClick={() => setFavoritesFilter("datapack")}>Datapacks</button>
                </div>
                <div class="inst-category-count-wrap">
                  <span class="inst-count-text">
                    <strong class="inst-count-bold">{instanceFavorites().length}</strong> {favoritesSearch().trim() ? "found" : "favorited"}
                  </span>
                </div>
              </div>
            </Show>
          </div>

          {/* ═══ INSTALLED CONTENT TAB ═══ */}
          <Show when={contentTab() === "installed"}>
          <Show when={!showCompanion() && (instance()?.mod_count || 0) === 0 && !installedSearch().trim()}>
            <div class="browse-status-pane">
              <div class="browse-status-icon"><IconPackage /></div>
              <div class="browse-status-title">No content installed</div>
              <div class="browse-status-text">Switch to Browse to discover mods, shaders, resource packs, and datapacks.</div>
              <button
                type="button"
                class="btn btn--primary btn--sm"
                style="margin-top:10px"
                onClick={() => setContentTab("browse")}
              >
                <span>Browse Content</span>
                <IconArrowRight />
              </button>
            </div>
          </Show>
          <Show when={totalInstalledCount() === 0 && ((instance()?.mod_count || 0) > 0 || installedSearch().trim().length > 0)}>
            <div class="browse-status-pane">
              <div class="browse-status-icon"><IconSearch /></div>
              <div class="browse-status-title">No matches found</div>
              <div class="browse-status-text">No installed content matches your filter.</div>
            </div>
          </Show>
          <Show when={(showCompanion() && installedPage() === 1) || pagedInstalledMods().length > 0}>
          <div class="inst-ledger">
            <Show when={showCompanion() && installedPage() === 1}>
              <div
                class={`inst-ledger-row ${activeInspectKey() === "companion" ? "active-inspect" : ""} ${instance()?.companion_enabled === false ? "is-disabled" : ""}`}
                style={{ opacity: installedSelectMode() ? "0.45" : undefined, cursor: installedSelectMode() ? "default" : "pointer" }}
                onClick={() => {
                  if (installedSelectMode()) return;
                  setSelectedInspectKey("companion");
                }}
              >
                <div class="inst-ledger-ico inst-ledger-ico--companion">
                  <img src={currentThemeLogo()} alt="" draggable={false} />
                </div>
                <div class="inst-ledger-main">
                  <div class="inst-ledger-top">
                    <span class="inst-ledger-name">Vermeil Companion Mod</span>
                    <span class="inst-ledger-author">by Vermeil</span>
                    <span class="mod-card-pill">Managed</span>
                    <Show when={companionUpdate()}>
                      <span class="mod-card-pill mod-card-pill--update">Update</span>
                    </Show>
                    <Show when={!companionUpdate() && activeCompanionBuild()?.recently_updated}>
                      <button
                        type="button"
                        class="mod-card-pill mod-card-pill--updated"
                        data-tip={
                          activeCompanionBuild()?.updated_from
                            ? `Updated from v${activeCompanionBuild()!.updated_from} — view changelog`
                            : "Recently updated — view changelog"
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedInspectKey("companion");
                          setChangelogTrigger((n) => n + 1);
                        }}
                      >
                        Updated
                      </button>
                    </Show>
                  </div>
                  <div class="inst-ledger-desc">Vermeil's custom in-game features on supported versions. Auto-installed and managed by the launcher.</div>
                </div>
                <Show when={effectiveCompanionVersion()}>
                  {(v) => <span class="inst-ledger-meta">{v()}</span>}
                </Show>
                <div class="inst-ledger-acts">
                  <Show when={companionUpdate()}>
                    {(upd) => (
                      <button
                        type="button"
                        class="btn btn--sm btn--success btn--mod-update tip-left"
                        disabled={installedSelectMode() || companionUpdating()}
                        data-tip={`Update to v${upd().version}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleUpdateCompanion(false);
                        }}
                      >
                        <Show when={companionUpdating()} fallback={<IconArrowUp />}>
                          <span class="spin-icon"><IconReload /></span>
                        </Show>
                        <span>{companionUpdating() ? "..." : "Update"}</span>
                      </button>
                    )}
                  </Show>
                  <TactileSwitch
                    class="tactile-switch--sm"
                    checked={instance()?.companion_enabled ?? true}
                    disabled={installedSelectMode()}
                    aria-label="Toggle Vermeil features on this instance"
                    onChange={async (next) => {
                      const inst = instance();
                      if (!inst) return;
                      try {
                        await setInstanceCompanionEnabled(inst.id, next);
                        await refetchInstances();
                        await refetchDetail();
                      } catch (e) {
                        showToast({ title: "Couldn't update", message: String(e), type: "error" });
                      }
                    }}
                  />
                </div>
              </div>
            </Show>
            <Show when={showCompanion() && installedPage() === 1 && (instance()?.mod_count || 0) === 0 && !installedSearch().trim() && installedFilter() !== "updates"}>
              <div class="inst-ledger-empty-inline">
                <div class="browse-status-icon"><IconPackage /></div>
                <div class="browse-status-title">No additional content installed</div>
                <div class="browse-status-text">Switch to Browse to discover mods, shaders, resource packs, and datapacks.</div>
                <button
                  type="button"
                  class="btn btn--primary btn--sm"
                  style="margin-top:8px"
                  onClick={() => setContentTab("browse")}
                >
                  <span>Browse Content</span>
                  <IconArrowRight />
                </button>
              </div>
            </Show>
            <For each={pagedInstalledMods()}>
              {(mod) => {
                const itemCat = () => resolveItemCategory(mod, instance()?.loader?.type);
                const isMod = () => itemCat() === "mod";
                const isCompatible = () => isInstalledModCompatible(mod, instance()?.loader?.type);
                const displayLoader = () => getInstalledModDisplayLoader(mod, instance()?.loader?.type);
                const loaderTitle = () => displayLoader().charAt(0).toUpperCase() + displayLoader().slice(1);
                const vnum = () => instance() ? contentVersion((mod as any).version_number, mod.filename, instance()!.game_version) : null;
                const isSelected = () => installedSelectMode() && selectedInstalled().has(mod.id);
                return (
                <div
                  class={`inst-ledger-row ${activeInspectKey() === `inst:${mod.id}` ? "active-inspect" : ""} ${isSelected() ? "is-selected-del" : ""} ${!mod.enabled ? "is-disabled" : ""}`}
                  style={{ opacity: isDeletingInstalled() && selectedInstalled().has(mod.id) ? "0.4" : undefined }}
                  onMouseDown={(e) => {
                    if (!installedSelectMode() || e.button !== 0) return;
                    if ((e.target as HTMLElement).closest("button, input, label")) return;
                    e.preventDefault();
                    installedDragActive = true;
                    installedDragTarget = !selectedInstalled().has(mod.id);
                    installedDragConsumedClick = true;
                    setInstalledSelectedState(mod.id, installedDragTarget);
                  }}
                  onMouseEnter={(e) => {
                    if (installedSelectMode() && installedDragActive && (e.buttons & 1) === 1) {
                      setInstalledSelectedState(mod.id, installedDragTarget);
                    }
                  }}
                  onClick={() => {
                    if (installedSelectMode()) {
                      if (installedDragConsumedClick) {
                        installedDragConsumedClick = false;
                        return;
                      }
                      setInstalledSelectedState(mod.id, !selectedInstalled().has(mod.id));
                      return;
                    }
                    handleInstalledCardClick(mod);
                  }}
                >
                  <Show when={installedSelectMode()}>
                    <div class={`mod-card-check ${selectedInstalled().has(mod.id) ? "is-selected" : ""}`}>
                      <Show when={selectedInstalled().has(mod.id)}>
                        <IconCheck />
                      </Show>
                    </div>
                  </Show>
                  <div class="inst-ledger-ico">
                    <Show when={resolveIconUrl(mod as any)} fallback={
                      <span class="side-icon" style="width:16px;height:16px">{(mod as any).category === "resourcepack" ? <IconShirt /> : (mod as any).category === "shader" ? <IconWand /> : <IconCube />}</span>
                    }>
                      <img
                        src={resolveIconUrl(mod as any)!}
                        alt=""
                        draggable={false}
                        onError={(e) => {
                          const fallback = (mod as any).icon_url;
                          if (fallback && e.currentTarget.src !== fallback) {
                            e.currentTarget.src = fallback;
                          } else {
                            e.currentTarget.style.display = "none";
                          }
                        }}
                      />
                    </Show>
                  </div>
                  <div class="inst-ledger-main">
                    <div class="inst-ledger-top">
                      <span class="inst-ledger-name">{mod.title || mod.filename}</span>
                      <Show when={(mod as any).author}>
                        <span class="inst-ledger-author">by {(mod as any).author}</span>
                      </Show>
                      <Show when={isMod() && !isCompatible()}>
                        <span class="mod-card-pill mod-card-pill--danger tip-below" data-tip={`Built for ${loaderTitle()}`}>Incompatible</span>
                      </Show>
                      <Show when={modUpdates().has(mod.project_id) && isCompatible()}>
                        <span class="mod-card-pill mod-card-pill--update">Update</span>
                      </Show>
                      <Show when={!isMod()}>
                        <span class="mod-card-pill">{categoryLabel(itemCat())}</span>
                      </Show>
                      <Show when={(mod as any).pinned}>
                        <span class="mod-card-pill tip-below" data-tip="Locked by dependency">held</span>
                      </Show>
                    </div>
                    <Show when={mod.description}>
                      <div class="inst-ledger-desc">{mod.description}</div>
                    </Show>
                  </div>
                  <Show when={vnum()}>
                    {(v) => <span class="inst-ledger-meta">{v()}</span>}
                  </Show>
                  <div class="inst-ledger-acts">
                    <Show when={modUpdates().has(mod.project_id) && isCompatible()}>
                      <button
                        class="btn btn--sm btn--success btn--mod-update tip-left"
                        disabled={installedSelectMode() || isTaskQueuedOrActive(mod.project_id, instance()?.id)}
                        data-tip={`Update to ${modUpdates().get(mod.project_id)?.latest_version_number}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleUpdateMod(mod.project_id, mod.title || mod.filename);
                        }}
                      >
                        <IconArrowUp />
                        <span>{isTaskActive(mod.project_id, instance()?.id) ? "..." : isTaskQueued(mod.project_id, instance()?.id) ? "Queued" : "Update"}</span>
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="card-remove-ghost tip-left"
                      data-tip="Remove"
                      aria-label="Remove"
                      disabled={installedSelectMode()}
                      onClick={async (e) => {
                        e.stopPropagation();
                        const inst = instance();
                        if (!inst) return;
                        await removeModFromInstance(inst.id, mod.id);
                        await refetchInstances();
                        await refetchDetail();
                      }}
                    >
                      <IconTrash />
                    </button>
                    <TactileSwitch
                      class="tactile-switch--sm"
                      checked={mod.enabled}
                      disabled={installedSelectMode() || (!mod.enabled && !isCompatible())}
                      aria-label={mod.enabled ? `Disable ${itemCat()}` : `Enable ${itemCat()}`}
                      onChange={async () => {
                        const inst = instance();
                        if (!inst) return;
                        try {
                          await toggleModInInstance(inst.id, mod.id);
                          await refetchInstances();
                          await refetchDetail();
                        } catch (err: any) {
                          showToast({
                            title: "Cannot enable mod",
                            message: String(err),
                            type: "error",
                          });
                        }
                      }}
                    />
                  </div>
                </div>
                );
              }}
            </For>
          </div>
          </Show>

          {/* Floating delete dock — appears when in select mode */}
          <Show when={installedSelectMode()}>
            <SelectionDock
              count={selectedInstalled().size}
              mode="delete"
              primaryLabel={isDeletingInstalled() ? "Deleting..." : "Delete"}
              primaryDisabled={selectedInstalled().size === 0 || isDeletingInstalled()}
              primaryLoading={isDeletingInstalled()}
              onPrimary={async () => {
                const inst = instance();
                if (!inst || selectedInstalled().size === 0) return;
                setIsDeletingInstalled(true);
                try {
                  const ids = Array.from(selectedInstalled());
                  const count = await removeModsFromInstance(inst.id, ids);
                  setSelectedInstalled(new Set<string>());
                  setInstalledSelectMode(false);
                  await refetchInstances();
                  await refetchDetail();
                  showToast({
                    title: "Content deleted",
                    message: `Removed ${count} ${count === 1 ? "entry" : "entries"}`,
                    type: "success",
                    autoCloseMs: 3000,
                  });
                } catch (e: any) {
                  showToast({
                    title: "Delete failed",
                    message: typeof e === "string" ? e : (e?.message || "Unknown error"),
                    type: "error",
                    autoCloseMs: 5000,
                  });
                } finally {
                  setIsDeletingInstalled(false);
                }
              }}
              onClear={() => {
                setInstalledSelectMode(false);
                setSelectedInstalled(new Set<string>());
              }}
              clearLabel="Cancel"
              icon={<IconTrash2 />}
            >
              <button
                class="btn btn--neutral btn--sm"
                onClick={() => {
                  const currentMods = installedFiltered();
                  if (selectedInstalled().size === currentMods.length && currentMods.length > 0) {
                    setSelectedInstalled(new Set<string>());
                  } else {
                    setSelectedInstalled(new Set(currentMods.map((m: any) => m.id)));
                  }
                }}
              >
                {selectedInstalled().size === installedFiltered().length && installedFiltered().length > 0
                  ? "Deselect All"
                  : "Select All"}
              </button>
            </SelectionDock>
          </Show>
        </Show>

        <Show when={contentTab() === "browse"}>
          <div class="browse-wrapper">
            <div class="browse-results">
              <Show when={instance()?.loader?.type === "vanilla" && (browseFilter() === "mod" || browseFilter() === "shader")}>
                <div class="vanilla-unsupported-panel">
                  <div class="vanilla-unsupported-art-wrap">
                    <div class="vanilla-unsupported-glow" />
                    <div class="vanilla-unsupported-art">
                      <div class="vanilla-cube-graphic">
                        <Show when={browseFilter() === "shader"} fallback={<IconCube />}>
                          <IconWand />
                        </Show>
                      </div>
                      <div class="vanilla-badge-slash" data-tip={browseFilter() === "shader" ? "Shaders unsupported" : "Mods unsupported"}>
                        <IconX />
                      </div>
                    </div>
                  </div>

                  <div class="vanilla-unsupported-header">
                    <span class="vanilla-unsupported-pill">Vanilla Loader Active</span>
                    <h3 class="vanilla-unsupported-title">
                      {browseFilter() === "shader" ? "Shaders Are Unsupported on Vanilla" : "Mods Are Unsupported on Vanilla"}
                    </h3>
                    <p class="vanilla-unsupported-desc">
                      {browseFilter() === "shader" ? (
                        <>
                          Vanilla Minecraft has no built-in shader pipeline. Shaderpacks (.zip) require a shader loader mod such as <strong>Iris</strong> (Fabric/NeoForge) or <strong>Oculus</strong> (Forge).
                        </>
                      ) : (
                        <>
                          This instance is running vanilla Minecraft. The official game engine cannot load or run code mods (.jar) without a modding loader such as <strong>Fabric</strong>, <strong>NeoForge</strong>, <strong>Forge</strong>, or <strong>Quilt</strong>.
                        </>
                      )}
                    </p>
                  </div>

                  <div class="vanilla-unsupported-guide">
                    <div class="vanilla-guide-card">
                      <div class="vanilla-guide-icon"><IconSettings /></div>
                      <div class="vanilla-guide-info">
                        <div class="vanilla-guide-title">{browseFilter() === "shader" ? "Want to use shaders?" : "Want to use mods?"}</div>
                        <div class="vanilla-guide-text">
                          {browseFilter() === "shader"
                            ? "Switch to Fabric or NeoForge in settings to enable Iris Shaders."
                            : "Change this instance's loader to Fabric, NeoForge, or Forge in settings."}
                        </div>
                      </div>
                      <button class="btn btn--primary btn--sm vanilla-guide-btn" onClick={() => { setMainTab("settings"); setInitialInstanceTab("settings"); }}>
                        Change Loader
                      </button>
                    </div>

                    <div class="vanilla-guide-card">
                      <div class="vanilla-guide-icon"><IconImage /></div>
                      <div class="vanilla-guide-info">
                        <div class="vanilla-guide-title">Looking for visuals?</div>
                        <div class="vanilla-guide-text">Vanilla supports custom textures, models, and audio packs without mods.</div>
                      </div>
                      <button class="btn btn--neutral btn--sm vanilla-guide-btn" onClick={() => setBrowseFilter("resourcepack")}>
                        Browse Resources
                      </button>
                    </div>

                    <div class="vanilla-guide-card">
                      <div class="vanilla-guide-icon"><IconWand /></div>
                      <div class="vanilla-guide-info">
                        <div class="vanilla-guide-title">Custom mechanics?</div>
                        <div class="vanilla-guide-text">Vanilla supports Datapacks for custom loot tables, recipes, and advancements.</div>
                      </div>
                      <button class="btn btn--neutral btn--sm vanilla-guide-btn" onClick={() => setBrowseFilter("datapack")}>
                        Browse Datapacks
                      </button>
                    </div>
                  </div>
                </div>
              </Show>

              <Show when={!(instance()?.loader?.type === "vanilla" && (browseFilter() === "mod" || browseFilter() === "shader")) && searching()}>
                <div class="browse-status-pane">
                  <div class="browse-loading-spinner" />
                  <div class="browse-status-text">Searching {modSource() === "curseforge" ? "CurseForge" : "Modrinth"}...</div>
                </div>
              </Show>

              <Show when={!(instance()?.loader?.type === "vanilla" && (browseFilter() === "mod" || browseFilter() === "shader")) && !searching() && displayBrowseResults().length === 0}>
                <div class="browse-status-pane">
                  <div class="browse-status-icon"><IconSearch /></div>
                  <div class="browse-status-title">No results found</div>
                  <div class="browse-status-text">
                    {searchQuery()
                      ? `No items matching "${searchQuery()}" were found.`
                      : "No compatible content found for this filter."}
                  </div>
                </div>
              </Show>

              <Show when={!(instance()?.loader?.type === "vanilla" && (browseFilter() === "mod" || browseFilter() === "shader")) && !searching() && displayBrowseResults().length > 0}>
                <div class="inst-ledger">
                <For each={displayBrowseResults()}>
                {(mod) => {
                  const currentCat = () => resolveItemCategory(mod, instance()?.loader?.type, browseFilter());
                  const tags = () => extractCardTags(mod.categories);
                  const isSel = () => selectMode() && selectedItems().has(mod.project_id);
                  return (
                  <div
                    class={`inst-ledger-row ${activeInspectKey() === `browse:${mod.project_id}` ? "active-inspect" : ""} ${isSel() ? "is-selected" : ""}`}
                    onMouseDown={(e) => {
                      if (!selectMode() || e.button !== 0) return;
                      if ((e.target as HTMLElement).closest("button, input, label")) return;
                      e.preventDefault();
                      browseDragActive = true;
                      browseDragTarget = isModInstalled(mod.project_id)
                        ? true
                        : !selectedItems().has(mod.project_id);
                      browseDragConsumedClick = true;
                      setBrowseSelectedState(mod, browseDragTarget);
                    }}
                    onMouseEnter={(e) => {
                      if (selectMode() && browseDragActive && (e.buttons & 1) === 1) {
                        setBrowseSelectedState(mod, browseDragTarget);
                      }
                    }}
                    onClick={() => handleCardClick(mod)}
                  >
                    <Show when={selectMode() && !isModInstalled(mod.project_id)}>
                      <div class={`mod-card-check ${selectedItems().has(mod.project_id) ? "is-selected" : ""}`}>
                        <Show when={selectedItems().has(mod.project_id)}>
                          <IconCheck />
                        </Show>
                      </div>
                    </Show>
                    <div class="inst-ledger-ico">
                      <Show when={mod.icon_url} fallback={<IconBolt />}>
                        <img src={mod.icon_url!} alt="" draggable={false} />
                      </Show>
                    </div>
                    <div class="inst-ledger-main">
                      <div class="inst-ledger-top">
                        <span class="inst-ledger-name">{mod.title}</span>
                        <Show when={mod.author}>
                          <span class="inst-ledger-author">by {mod.author}</span>
                        </Show>
                      </div>
                      <div class="inst-ledger-desc">{mod.description}</div>
                    </div>
                    <Show
                      when={browseFilter() === "all" && currentCat() !== "mod"}
                      fallback={
                        <Show when={tags().tag}>
                          <span class="mod-card-pill">{tags().tag}</span>
                        </Show>
                      }
                    >
                      <span class="mod-card-pill">{categoryLabel(currentCat())}</span>
                    </Show>
                    <span class="inst-ledger-meta">{formatDownloads(mod.downloads)}</span>
                    <div class="inst-ledger-acts">
                      <button
                        type="button"
                        class={`card-fav-ghost tip-left ${isFavorite(modSource(), mod.project_id) ? "active" : ""}`}
                        data-tip={isFavorite(modSource(), mod.project_id) ? "Unfavorite" : "Favorite"}
                        aria-label="Toggle favorite"
                        onClick={(e) => {
                          e.stopPropagation();
                          const cat = resolveItemCategory(mod, instance()?.loader?.type, browseFilter());
                          toggleFavoriteItem({
                            id: `${modSource()}:${mod.project_id}`,
                            platform: modSource(),
                            project_id: mod.project_id,
                            slug: mod.slug,
                            title: mod.title,
                            description: mod.description,
                            author: mod.author,
                            icon_url: mod.icon_url,
                            category: cat as any,
                            loaders: mod.categories || [],
                            versions: mod.versions || [],
                            version_name: mod.version_name,
                            date_added: new Date().toISOString(),
                          });
                        }}
                      >
                        <IconHeart filled={isFavorite(modSource(), mod.project_id)} />
                      </button>
                      <Show when={isModInstalled(mod.project_id)}>
                        <span class="inst-status-pill inst-status-pill--installed"><IconCheck /> Installed</span>
                      </Show>
                      <Show when={!isModInstalled(mod.project_id) && !selectMode()}>
                        <button
                          class="btn btn--sm btn--primary"
                          disabled={isTaskQueuedOrActive(mod.project_id, instance()?.id)}
                          onClick={(e) => { e.stopPropagation(); handleCardInstall(mod); }}
                        >
                          <Show when={!isTaskQueuedOrActive(mod.project_id, instance()?.id)}>
                            <IconPlus />
                          </Show>
                          <span>{isTaskActive(mod.project_id, instance()?.id) ? "..." : isTaskQueued(mod.project_id, instance()?.id) ? "Queued" : "Install"}</span>
                        </button>
                      </Show>
                    </div>
                  </div>
                  );
                }}
              </For>
              </div>
              </Show>
            </div>

            {/* Bulk install floating dock */}
            <Show when={selectMode() && selectedItems().size > 0 && !bulkInstalling()}>
              <SelectionDock
                count={selectedItems().size}
                mode="install"
                primaryLabel="Install"
                onPrimary={handleBulkInstall}
                onClear={() => setSelectedItems(new Map())}
                icon={<IconDownload />}
              />
            </Show>
          </div>
        </Show>

        {/* ═══ FAVORITES CONTENT TAB ═══ */}
        <Show when={contentTab() === "favorites"}>
          <div class="inst-browse-pane">
            <Show when={favoriteList().filter(f => f.category !== "modpack").length === 0}>
              <div class="browse-status-pane">
                <div class="browse-status-icon"><IconHeart /></div>
                <div class="browse-status-title">No favorites saved yet</div>
                <div class="browse-status-text">
                  Click the heart icon on any mod, resource pack, shader, or datapack to bookmark it here for fast 1-click access across all instances.
                </div>
              </div>
            </Show>

            <Show when={favoriteList().filter(f => f.category !== "modpack").length > 0 && instanceFavorites().length === 0}>
              <div class="browse-status-pane">
                <div class="browse-status-icon"><IconSearch /></div>
                <div class="browse-status-title">No matching favorites</div>
                <div class="browse-status-text">
                  {favoritesSearch()
                    ? `No favorites matching "${favoritesSearch()}" were found.`
                    : "No favorite items match this category filter."}
                </div>
              </div>
            </Show>

            <Show when={instanceFavorites().length > 0}>
              <div class="inst-ledger">
                <For each={pagedFavorites()}>
                  {(fav) => {
                    const compat = checkFavCompatibility(fav);
                    const installed = isModInstalled(fav.project_id);
                    const isQueuedOrActive = isTaskQueuedOrActive(fav.project_id, instance()?.id);

                    return (
                      <div
                        class={`inst-ledger-row ${activeInspectKey() === `fav:${fav.id}` ? "active-inspect" : ""} ${!compat.compatible ? "is-disabled" : ""}`}
                        onClick={() => handleFavoriteCardClick(fav)}
                      >
                        <div class="inst-ledger-ico">
                          <Show
                            when={fav.local_icon_path ? (resolveAssetUrl(fav.local_icon_path) || fav.icon_url) : fav.icon_url}
                            fallback={
                              <span class="side-icon" style="width:16px;height:16px">
                                {fav.category === "resourcepack" ? <IconShirt /> : fav.category === "shader" ? <IconWand /> : <IconCube />}
                              </span>
                            }
                          >
                            <img
                              src={(fav.local_icon_path ? (resolveAssetUrl(fav.local_icon_path) || fav.icon_url) : fav.icon_url)!}
                              alt=""
                              draggable={false}
                              onError={(e) => {
                                if (fav.icon_url && e.currentTarget.src !== fav.icon_url) {
                                  e.currentTarget.src = fav.icon_url;
                                } else {
                                  e.currentTarget.style.display = "none";
                                }
                              }}
                            />
                          </Show>
                        </div>
                        <div class="inst-ledger-main">
                          <div class="inst-ledger-top">
                            <span class="inst-ledger-name">{fav.title}</span>
                            <Show when={fav.author}>
                              <span class="inst-ledger-author">by {fav.author}</span>
                            </Show>
                            <Show when={!compat.compatible && compat.reason}>
                              <span class="mod-card-pill mod-card-pill--danger">{compat.reason}</span>
                            </Show>
                          </div>
                          <div class="inst-ledger-desc">{fav.description}</div>
                        </div>
                        <span class={`mod-card-pill ${fav.platform === "modrinth" ? "mod-card-pill--mr" : "mod-card-pill--cf"}`}>
                          {fav.platform === "modrinth" ? "MR" : "CF"}
                        </span>
                        <span class="mod-card-pill">{categoryLabel(fav.category)}</span>
                        <div class="inst-ledger-acts">
                          <button
                            type="button"
                            class={`card-fav-ghost tip-left ${isFavorite(fav.platform, fav.project_id) ? "active" : ""}`}
                            data-tip={isFavorite(fav.platform, fav.project_id) ? "Unfavorite" : "Favorite"}
                            aria-label="Toggle favorite"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleFavoriteItem(fav);
                            }}
                          >
                            <IconHeart filled={isFavorite(fav.platform, fav.project_id)} />
                          </button>
                          <Show when={installed}>
                            <span class="inst-status-pill inst-status-pill--installed"><IconCheck /> Installed</span>
                          </Show>
                          <Show when={!installed}>
                            <button
                              class="btn btn--sm btn--primary"
                              disabled={isQueuedOrActive || !compat.compatible}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleInstallFavorite(fav);
                              }}
                            >
                              <Show when={!isQueuedOrActive}>
                                <IconPlus />
                              </Show>
                              <span>
                                {isTaskActive(fav.project_id, instance()?.id)
                                  ? "..."
                                  : isTaskQueued(fav.project_id, instance()?.id)
                                  ? "Queued"
                                  : "Install"}
                              </span>
                            </button>
                          </Show>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        </Show>
          </div>{/* /.inst-ledger-col */}

          {/* ═══ LIVE RIGHT-SIDE INSPECTOR PANEL (TABBED: OVERVIEW | VERSIONS) ═══ */}
          <ModInspector
            item={inspectedContent()}
            instanceId={instance()?.id ?? ""}
            loader={instance()?.loader?.type ?? ""}
            gameVersion={instance()?.game_version ?? ""}
            companionVersion={effectiveCompanionVersion()}
            companionEnabled={instance()?.companion_enabled}
            companionBuilds={companionBuilds()}
            openVersionsTrigger={versionsTrigger()}
            openChangelogTrigger={changelogTrigger()}
            busy={(() => {
              const cur = inspectedContent();
              if (!cur || cur.kind !== "mod") return false;
              return isTaskQueuedOrActive(cur.mod.project_id, instance()?.id);
            })()}
            onInstall={(mod, version) => {
              if (version) {
                handleInstallMod(mod, version.id);
              } else {
                handleCardInstall(mod);
              }
            }}
            onToggleInstalled={async (mod) => {
              const inst = instance();
              if (!inst) return;
              try {
                await toggleModInInstance(inst.id, mod.id);
                await refetchInstances();
                await refetchDetail();
              } catch (err: any) {
                showToast({ title: "Cannot toggle mod", message: String(err), type: "error" });
              }
            }}
            onRemoveInstalled={async (mod) => {
              const inst = instance();
              if (!inst) return;
              await removeModFromInstance(inst.id, mod.id);
              await refetchInstances();
              await refetchDetail();
            }}
            onUpdateInstalled={handleUpdateMod}
            onConvertInstalled={handleConvertMod}
            onCompanionChanged={async () => {
              await refetchInstances();
              await refetchDetail();
              await refreshCompanionBuilds(false);
            }}
          />
        </div>
      </Show>

      {/* ═══ FILES TAB ═══ */}
      <Show when={mainTab() === "files"}>
        <div class="inst-files-view">
          {/* Explorer Header: Breadcrumbs + Filter + Actions */}
          <div class="inst-files-toolbar">
            <div class="inst-files-nav">
              <Show when={filePath()}>
                <button class="btn btn--sm btn--icon tip-below tip-left" onClick={navigateUp} data-tip="Up one folder" aria-label="Up one folder">
                  <IconArrowLeft />
                </button>
              </Show>
              <nav class="inst-files-breadcrumbs" aria-label="Directory path">
                <button
                  type="button"
                  class={`inst-crumb ${!filePath() ? "active" : ""}`}
                  onClick={() => navigateToFolder(undefined)}
                >
                  .minecraft
                </button>
                <For each={fileBreadcrumbs()}>
                  {(crumb, idx) => (
                    <>
                      <span class="inst-crumb-sep"><IconChevronRight /></span>
                      <button
                        type="button"
                        class={`inst-crumb ${idx() === fileBreadcrumbs().length - 1 ? "active" : ""}`}
                        onClick={() => navigateToFolder(crumb.path)}
                      >
                        {crumb.label}
                      </button>
                    </>
                  )}
                </For>
              </nav>
            </div>

            <div class="inst-files-actions">
              <span class="inst-files-summary">
                {fileCounts().folders} {fileCounts().folders === 1 ? "folder" : "folders"} · {fileCounts().files} {fileCounts().files === 1 ? "file" : "files"}
              </span>
              <div class="inst-files-search">
                <span class="inst-search-icon"><IconSearch /></span>
                <input
                  class="field-control inst-search-input"
                  placeholder="Filter files..."
                  value={fileSearch()}
                  onInput={(e) => setFileSearch(e.currentTarget.value)}
                />
                <Show when={fileSearch().length > 0}>
                  <button class="inst-search-clear tip-below" onClick={() => setFileSearch("")} data-tip="Clear filter" aria-label="Clear filter">
                    <IconX />
                  </button>
                </Show>
              </div>
              <button class="btn btn--sm btn--icon tip-below" onClick={() => loadFiles()} data-tip="Refresh" aria-label="Refresh files">
                <IconRefresh />
              </button>
              <button class="btn btn--sm" onClick={() => openInstanceFolder(instance()!.id, filePath())}>
                <IconFolderOpen />
                <span>Open in Explorer</span>
              </button>
            </div>
          </div>

          {/* Obsidian Studio File Ledger */}
          <div class="inst-files-ledger">
            <div class="inst-files-head">
              <span>Name</span>
              <span>Type</span>
              <span class="inst-files-col-right">Size</span>
              <span class="inst-files-col-right">Modified</span>
            </div>

            <Show
              when={sortedFilteredFiles().length > 0}
              fallback={
                <div class="inst-files-empty">
                  <IconFolderOpen />
                  <span>{fileSearch().trim() ? `No items matching "${fileSearch()}"` : "This folder is empty"}</span>
                </div>
              }
            >
              <div class="inst-files-body">
                <For each={sortedFilteredFiles()}>
                  {(file) => (
                    <div
                      class={`inst-file-row ${file.is_dir ? "inst-file-row--dir" : ""}`}
                      onClick={() => file.is_dir && navigateToFolder(file.path)}
                    >
                      <div class="inst-file-name-cell">
                        <span class={`inst-file-ico ${file.is_dir ? "inst-file-ico--dir" : ""}`}>
                          <Show when={file.is_dir} fallback={<IconFileText />}>
                            <IconFolderOpen />
                          </Show>
                        </span>
                        <span class="inst-file-name">{file.name}</span>
                      </div>
                      <div class="inst-file-type-cell">
                        <span class={`inst-file-pill ${file.is_dir ? "inst-file-pill--dir" : ""}`}>
                          {file.is_dir ? "Folder" : fileExtLabel(file.name)}
                        </span>
                      </div>
                      <div class="inst-file-size-cell inst-files-col-right">
                        {file.is_dir ? "—" : formatSize(file.size)}
                      </div>
                      <div class="inst-file-date-cell inst-files-col-right">
                        <span>{file.modified ? formatDate(file.modified) : "—"}</span>
                        <Show when={file.is_dir}>
                          <span class="inst-file-chevron"><IconChevronRight /></span>
                        </Show>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>
      </Show>

      {/* ═══ WORLDS TAB ═══ */}
      <Show when={mainTab() === "worlds"}>
        <div class="inst-worlds-view">
          {/* Worlds Toolbar */}
          <div class="inst-worlds-toolbar">
            <div class="inst-worlds-toolbar-left">
              <span class="inst-worlds-toolbar-title">Worlds</span>
              <span class="inst-worlds-toolbar-count">
                {worlds().length} {worlds().length === 1 ? "world" : "worlds"}
              </span>
            </div>
            <div class="inst-worlds-toolbar-right">
              <button
                class="btn btn--sm"
                onClick={() => loadWorlds()}
                data-tip="Refresh worlds list"
                class:tip-below={true}
              >
                <IconReload /> Refresh
              </button>
              <button
                class="btn btn--sm"
                onClick={() => openInstanceFolder(instance()!.id, "saves")}
                data-tip="Open saves folder in file explorer"
                class:tip-below={true}
                class:tip-right={true}
              >
                <IconFolderOpen /> Open Saves Folder
              </button>
            </div>
          </div>

          {/* Empty State */}
          <Show when={worlds().length === 0}>
            <div class="inst-worlds-empty">
              <div class="inst-worlds-empty-icon">
                <IconGlobe />
              </div>
              <h3 class="inst-worlds-empty-title">No Worlds Found</h3>
              <p class="inst-worlds-empty-desc">
                This instance doesn't have any singleplayer worlds yet. Launch the game and create a world, or drop existing saves into your saves folder.
              </p>
              <div class="inst-worlds-empty-actions">
                <button
                  class="btn btn--primary"
                  onClick={handlePlayOrStop}
                  disabled={isCurrentInstanceInstalling() || Boolean(launchingInstanceId())}
                >
                  <IconPlay /> Launch Game
                </button>
                <button
                  class="btn"
                  onClick={() => openInstanceFolder(instance()!.id, "saves")}
                >
                  <IconFolderOpen /> Open Saves Folder
                </button>
              </div>
            </div>
          </Show>

          {/* 3-Column Bento Grid */}
          <Show when={worlds().length > 0}>
            <div class="inst-worlds-grid">
              <For each={worlds()}>
                {(world) => {
                  const modeClass = () => {
                    const m = (world.game_mode || "survival").toLowerCase();
                    if (m.includes("hardcore")) return "badge--hardcore";
                    if (m.includes("creative")) return "badge--creative";
                    if (m.includes("adventure")) return "badge--adventure";
                    return "badge--survival";
                  };

                  return (
                    <div
                      class="inst-world-card"
                      onClick={() => handlePlayWorld(world)}
                    >
                      {/* Flush Square 96px Thumbnail */}
                      <div class="inst-world-thumb">
                        <Show
                          when={world.icon}
                          fallback={
                            <div
                              class={`inst-world-globe-glyph ${loaderBannerColor(instance()?.loader?.type || "vanilla")}`}
                              style="width: 100%; height: 100%;"
                            >
                              <IconGlobe />
                            </div>
                          }
                        >
                          <img src={world.icon!} alt={world.name} />
                        </Show>
                      </div>

                      {/* Card Body */}
                      <div class="inst-world-body">
                        <div class="inst-world-top">
                          <div class="tip-left" data-tip={world.name} style="min-width: 0; flex: 1;">
                            <div class="inst-world-title">
                              {world.name}
                            </div>
                          </div>
                          <div class="inst-world-badges-row">
                            <span class={`badge badge--mode ${modeClass()}`}>
                              {world.game_mode || "Survival"}
                            </span>
                            <span class="badge badge--size">
                              {world.size_mb} MB
                            </span>
                          </div>
                        </div>

                        <div class="inst-world-meta-row">
                          <Show when={world.play_time_seconds > 0}>
                            <span class="inst-world-meta-stat">
                              <IconClock /> {formatPlaytime(world.play_time_seconds)}
                            </span>
                            <span class="inst-world-meta-dot">·</span>
                          </Show>
                          <span class="inst-world-meta-date">
                            {formatLastPlayed(world.last_played)}
                          </span>
                        </div>

                        <div class="inst-world-actions">
                          <button
                            class="btn btn--sm btn--primary inst-world-play-action"
                            onClick={(e) => {
                              e.stopPropagation();
                              handlePlayWorld(world);
                            }}
                          >
                            <IconPlay /> Play
                          </button>
                          <button
                            class="btn btn--sm inst-world-folder-btn tip-right"
                            onClick={(e) => {
                              e.stopPropagation();
                              openInstanceFolder(instance()!.id, `saves/${world.folder_name}`);
                            }}
                            data-tip="Open save folder"
                          >
                            <IconFolderOpen />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      {/* ═══ LOGS TAB ═══ */}
      <Show when={mainTab() === "logs"}>
        <Show
          when={!logsPoppedOut()}
          fallback={
            <div class="logs-detached">
              <div style="font-size:var(--fs-sm)">Logs are open in a separate window.</div>
              <button class="btn" onClick={() => closeLogsWindow()}>Bring logs back</button>
            </div>
          }
        >
          <div class="inst-logs-tab" style="margin-top:var(--space-4)">
            <div class="log-toolbar">
              {/* Filter chips on the left */}
              <div class="log-toolbar-filters">
                <button
                  type="button"
                  class={`log-filter-btn ${logFilters().has("all") ? "active" : ""}`}
                  onClick={() => toggleLogFilter("all")}
                >
                  All
                </button>
                <button
                  type="button"
                  class={`log-filter-btn error ${logFilters().has("error") ? "active" : ""}`}
                  onClick={() => toggleLogFilter("error")}
                >
                  Errors
                </button>
                <button
                  type="button"
                  class={`log-filter-btn warn ${logFilters().has("warn") ? "active" : ""}`}
                  onClick={() => toggleLogFilter("warn")}
                >
                  Warnings
                </button>
              </div>

              {/* Search input — case-insensitive substring match across log lines. */}
              <div class="log-toolbar-search">
                <span class="log-toolbar-search-icon"><IconSearch /></span>
                <input
                  class="log-toolbar-search-input"
                  type="text"
                  spellcheck={false}
                  placeholder="Search logs..."
                  value={logSearch()}
                  onInput={(e) => setLogSearch(e.currentTarget.value)}
                />
                <Show when={logSearch()}>
                  <button
                    type="button"
                    class="log-toolbar-search-clear tip-below"
                    onClick={() => setLogSearch("")}
                    data-tip="Clear search"
                    aria-label="Clear search"
                  >
                    <span class="side-icon"><IconX /></span>
                  </button>
                </Show>
              </div>

              {/* Jump-to-top / jump-to-bottom + line count on the right */}
              <button
                type="button"
                class="log-toolbar-jump tip-below"
                onClick={jumpToTop}
                data-tip="Jump to top"
                aria-label="Jump to top"
              >
                <IconArrowUp />
              </button>
              <button
                type="button"
                class={`log-toolbar-jump tip-below ${autoScrollLogs() ? "active" : ""}`}
                onClick={jumpToBottom}
                data-tip={autoScrollLogs() ? "Lock scroll active (following)" : "Jump to bottom & lock scroll"}
                aria-label="Jump to latest"
              >
                <IconArrowDown />
              </button>
              <span class="log-toolbar-count">
                <Show when={filteredLogs().length !== logs().length} fallback={`${logs().length} lines`}>
                  {filteredLogs().length} / {logs().length} lines
                </Show>
              </span>
            </div>

            <div class="log-viewer-frame">
              {/* Log placeholder — Feather-style terminal icon (MIT).
                  Pinned to the frame so it stays centered regardless of log scroll.
                  Disappears as soon as any log line is present. */}
              <Show when={filteredLogs().length === 0}>
                <div class="log-ascii-backdrop">
                  <svg xmlns="http://www.w3.org/2000/svg" width="220" height="220" viewBox="0 0 24 24" fill="none" stroke="url(#log-grad)" stroke-width="0.7" stroke-linecap="round" stroke-linejoin="round">
                    <defs>
                      <linearGradient id="log-grad" x1="0%" y1="0%" x2="100%" y2="100%">
                        <stop offset="0%" stop-color="var(--accent-cyan)" />
                        <stop offset="100%" stop-color="var(--accent)" />
                      </linearGradient>
                    </defs>
                    <rect x="2" y="3" width="20" height="18" rx="2" />
                    <polyline points="7 8 10 11 7 14" />
                    <line x1="13" y1="14" x2="17" y2="14" />
                  </svg>
                </div>
              </Show>

              <div
                class="log-viewer"
                ref={(el) => {
                  viewerEl = el;
                  el.addEventListener("scroll", onViewerScroll, { passive: true });
                  el.addEventListener("wheel", onViewerWheel, { passive: true });
                  onCleanup(() => {
                    el.removeEventListener("scroll", onViewerScroll);
                    el.removeEventListener("wheel", onViewerWheel);
                    if (viewerEl === el) viewerEl = undefined;
                  });
                  requestAnimationFrame(() => {
                    if (viewerEl && autoScrollLogs()) {
                      snapToBottom();
                    }
                  });
                }}
              >
                <Show when={filteredLogs().length === 0}>
                  <div class="log-empty-hint">
                    <Show
                      when={gameRunning()}
                      fallback={
                        <Show
                          when={logSearch()}
                          fallback={<span>No logs yet. Launch the game to see output here.</span>}
                        >
                          <span>No matches for "{logSearch()}".</span>
                        </Show>
                      }
                    >
                      <span>Waiting for game output...</span>
                    </Show>
                  </div>
                </Show>
                <For each={filteredLogs()}>
                  {(line) => (
                    <div class={`log-line ${getLineClass(line)}`}>
                      <span class="log-prompt" aria-hidden="true">&gt;</span>
                      <span class="log-text">{line}</span>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </div>
        </Show>
      </Show>

      </div>{/* /.inst-studio-canvas */}

      {/* Compatibility Confirmation Modal */}
      <Show when={incompatiblePrompt()}>
        {(prompt) => (
          <div class="modal-overlay" onClick={() => setIncompatiblePrompt(null)}>
            <div
              class="modal panel panel--bracketed"
              style="max-width: 500px; width: 100%;"
              onClick={(e) => e.stopPropagation()}
            >
              <div class="modal-header">
                <div class="modal-header-left">
                  <span class="card-section-tag tag-settings-accent">
                    COMPATIBILITY NOTICE
                  </span>
                  <span class="modal-title">
                    No Matching Version Found
                  </span>
                </div>
              </div>

              <div class="modal-body" style="display: flex; flex-direction: column; gap: 16px;">
                {/* Target Content Banner */}
                <div style="display: flex; align-items: center; gap: 14px; padding: 12px; background: var(--surface-sunken); border: 1px solid var(--border); border-radius: var(--radius-sm, 4px);">
                  <div style="width: 44px; height: 44px; border-radius: var(--radius-sm, 4px); overflow: hidden; background: var(--surface-panel); display: flex; align-items: center; justify-content: center; flex-shrink: 0; border: 1px solid var(--border);">
                    <Show
                      when={prompt().mod.icon_url}
                      fallback={<span style="color: var(--accent);"><IconPackage /></span>}
                    >
                      <img
                        src={prompt().mod.icon_url!}
                        alt=""
                        style="width: 100%; height: 100%; object-fit: cover;"
                      />
                    </Show>
                  </div>
                  <div style="display: flex; flex-direction: column; min-width: 0; flex: 1;">
                    <span style="font-weight: 600; font-size: var(--fs-md, 14px); color: var(--text-bright, #fff); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                      {prompt().mod.title}
                    </span>
                    <span style="font-size: var(--fs-xs, 12px); color: var(--text-muted); text-transform: capitalize;">
                      {prompt().category === "resourcepack" ? "Resource Pack" : prompt().category === "shader" ? "Shader Pack" : prompt().category}
                      {prompt().mod.author ? ` · by ${prompt().mod.author}` : ""}
                    </span>
                  </div>
                </div>

                {/* Explanation Text */}
                <div style="font-size: var(--fs-sm, 13px); line-height: 1.5; color: var(--text);">
                  <p style="margin: 0 0 10px 0;">
                    No release strictly targeting <strong>Minecraft {prompt().gameVersion}</strong>
                    <Show when={prompt().category === "mod" && prompt().loader && prompt().loader !== "vanilla"}>
                      {" "}(<strong>{prompt().loader}</strong>)
                    </Show>{" "}
                    was found for this {prompt().category === "resourcepack" ? "resource pack" : prompt().category === "shader" ? "shader" : "content"}.
                  </p>
                  <Show
                    when={prompt().category === "resourcepack" || prompt().category === "shader"}
                    fallback={
                      <p style="margin: 0; color: var(--warn);">
                        Installing an incompatible mod may cause Minecraft to crash during startup or corrupt instance state.
                      </p>
                    }
                  >
                    <p style="margin: 0; color: var(--text-muted);">
                      Resource packs and shaders frequently continue to work across Minecraft releases. You can force-install the latest available build or browse all files.
                    </p>
                  </Show>
                </div>

                {/* Version details box */}
                <div style="display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; background: var(--surface-sunken); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--fs-xs, 12px);">
                  <div style="display: flex; justify-content: space-between; gap: 12px;">
                    <span style="color: var(--text-muted);">Instance target:</span>
                    <span style="font-weight: 500; color: var(--text-bright);">
                      Minecraft {prompt().gameVersion}
                      <Show when={prompt().loader && prompt().loader !== "vanilla"}>
                        {" "}· {prompt().loader}
                      </Show>
                    </span>
                  </div>
                  <div style="display: flex; justify-content: space-between; gap: 12px;">
                    <span style="color: var(--text-muted);">Latest available build:</span>
                    <span style="font-weight: 500; color: var(--accent);">
                      <Show when={!prompt().resolvingVersion} fallback={"Resolving..."}>
                        {prompt().latestVersionName || prompt().latestVersionId || "Latest release"}
                      </Show>
                    </span>
                  </div>
                  <Show when={prompt().supportedVersions.length > 0}>
                    <div style="display: flex; justify-content: space-between; gap: 12px;">
                      <span style="color: var(--text-muted);">Known versions:</span>
                      <span style="color: var(--text); text-align: right; max-width: 240px; display: inline-flex;" data-tip={prompt().supportedVersions.join(", ")}>
                        <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                          {prompt().supportedVersions.slice(0, 5).join(", ")}
                          {prompt().supportedVersions.length > 5 ? ` +${prompt().supportedVersions.length - 5} more` : ""}
                        </span>
                      </span>
                    </div>
                  </Show>
                </div>
              </div>

              {/* Modal Footer with Actions */}
              <div class="modal-footer" style="display: flex; align-items: center; justify-content: flex-end; gap: 8px;">
                <button
                  type="button"
                  class="btn btn--subtle"
                  onClick={() => setIncompatiblePrompt(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn btn--neutral"
                  onClick={() => {
                    const p = prompt();
                    setIncompatiblePrompt(null);
                    setSelectedInspectKey(`browse:${p.mod.project_id}`);
                    setVersionsTrigger((n) => n + 1);
                  }}
                >
                  Browse All Versions
                </button>
                <button
                  type="button"
                  class="btn btn--primary"
                  disabled={prompt().resolvingVersion || !prompt().latestVersionId}
                  onClick={() => {
                    const p = prompt();
                    setIncompatiblePrompt(null);
                    if (p.latestVersionId) {
                      handleInstallMod(p.mod, p.latestVersionId);
                    }
                  }}
                >
                  <IconDownload />
                  <span>Install Latest Anyway</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </Show>

      </Show>

      <ChangeLoaderModal />
    </div>
  );
};

export default InstanceMods;
