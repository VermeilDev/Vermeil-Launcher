// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createResource, Show, For, onMount, onCleanup, createEffect } from "solid-js";
import { getSettings, saveSettings, invalidateIpcCache, setWindowPreset, getCacheSize, purgeCache, getSharedGameDataSize, purgeSharedGameData, getAppDirectory, openAppDirectory, LauncherSettings, detectJavaInstallations, validateJavaPath, setJavaPath, installRecommendedJava, deleteJavaInstall, pruneInvalidJavaPaths, getSystemMemory, JavaInstall, testCurseforgeKey, testModrinthToken, ApiKeyTestResult } from "../ipc/commands";
import { setActiveScreen, setActiveInstanceId, setInitialInstanceTab, instances, refetchInstances, showToast, setDownloadToastsEnabled, setAutoHideDockSetting, setPaginationPosition, applyTheme, applyRuntimeSettings, trackDownload, completeDownload, failDownload, downloads, cloudConnected, isDockHidden } from "../App";
import { loadFavorites } from "../services/favorites";
import { THEMES } from "../lib/theme";
import { checkForUpdates } from "../services/updater";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { IconDownload, IconReload, IconSearch, IconFolderOpen, IconTrash, IconModrinth, IconCurseForge, IconChevronRight, IconGlobe, IconMonitor, IconBolt, IconX, IconInfo, IconPalette, IconCpu, IconHardDrive, IconPuzzle, IconEye, IconEyeOff } from "../components/Icons";
import JavaPathInput from "../components/JavaPathInput";
import JavaChooserModal from "../modals/JavaChooserModal";
import Dropdown from "../components/Dropdown";
import KeybindCapture from "../components/KeybindCapture";
import { loaderBadgeClass, loaderLabel } from "../lib/loader";
import { detectJavaVendor, javaActionButtonLabel, javaActionButtonTip, javaVendorFullName, javaVendorShortName, javaVendorOwner } from "../lib/java";
import { KEYBINDS, resolveBinding } from "../lib/keybinds";
import { listen } from "@tauri-apps/api/event";
import { resolveAssetUrl } from "../lib/assets";
import TactileSwitch from "../components/TactileSwitch";

type SettingsTab = "launch" | "game" | "storage" | "appearance" | "behavior" | "keybinds" | "about";
type GameSubTab = "video" | "controls" | "audio" | "instances";

/// Clamp a concurrency setting to a per-field range. The download semaphore is
/// capped at 10 because most CDNs throttle individual clients past that point;
/// the write semaphore can safely go higher because disk I/O is local.
const clampConcurrency = (n: number, max: number): number =>
  Math.max(1, Math.min(max, Math.round(Number.isNaN(n) ? 10 : n)));

const clampSpeedLimit = (n: number, max = 500): number =>
  Math.max(0, Math.min(max, Math.round(Number.isNaN(n) ? 0 : n)));


// Module-level Java state: persists across screen switches so background installs
// don't abort, state isn't reset, and buttons remain disabled/queued when navigating
// between Settings, Downloads, Home, etc.
const JAVA_SLOTS: number[] = [25, 21, 17, 8];
const [javaDetections, setJavaDetections] = createSignal<JavaInstall[]>([]);
const [javaBusy, setJavaBusy] = createSignal<Record<number, "install" | "detect" | "browse" | "delete" | "queued" | null>>({});
const setJavaSlotBusy = (major: number, busy: "install" | "detect" | "browse" | "delete" | "queued" | null) => {
  setJavaBusy(prev => ({ ...prev, [major]: busy }));
};

interface JavaQueueTask {
  major: number;
  dlId: string;
  distroName: string;
  ownerName: string;
}

const javaQueue: JavaQueueTask[] = [];
let isProcessingJavaQueue = false;

const processJavaQueue = async () => {
  if (isProcessingJavaQueue) return;
  isProcessingJavaQueue = true;

  while (javaQueue.length > 0) {
    const task = javaQueue[0];
    const { major, dlId, distroName, ownerName } = task;

    // If user cancelled while queued in Downloads tab:
    const entry = downloads().find(d => d.id === dlId);
    if (entry && (entry.status === "failed" || entry.status === "completed")) {
      setJavaSlotBusy(major, null);
      javaQueue.shift();
      continue;
    }

    setJavaSlotBusy(major, "install");

    try {
      const install = await installRecommendedJava(major);
      // Refresh detections so the install shows up in the local cache too.
      setJavaDetections(prev => {
        const without = prev.filter(i => i.path !== install.path);
        return [...without, install];
      });
      window.dispatchEvent(new CustomEvent("vermeil-settings-changed"));
      completeDownload(
        dlId,
        `Java ${major} (${distroName})`,
        install.full_version,
        {
          gameVersion: `Java ${major}`,
          author: ownerName,
        }
      );
    } catch (e) {
      failDownload(dlId, String(e));
    } finally {
      setJavaSlotBusy(major, null);
      javaQueue.shift();
    }
  }

  isProcessingJavaQueue = false;
};

const Settings: Component = () => {
  const [tab, setTab] = createSignal<SettingsTab>("launch");
  const [gameSubTab, setGameSubTab] = createSignal<GameSubTab>("video");
  const [search, setSearch] = createSignal("");
  let canvasRef: HTMLDivElement | undefined;
  const q = () => search().trim().toLowerCase();
  const isSearching = () => q().length > 0;

  /** Comprehensive multi-token matcher with hyphen/underscore/slash normalization. */
  const matches = (...texts: (string | undefined | null | number)[]): boolean => {
    const query = q();
    if (!query) return true;
    const combined = texts
      .filter((t): t is string | number => t !== null && t !== undefined)
      .map((t) => String(t).toLowerCase())
      .join(" ");

    if (combined.includes(query)) return true;

    const normCombined = combined.replace(/[-_/]/g, " ");
    const normQuery = query.replace(/[-_/]/g, " ");
    if (normCombined.includes(normQuery)) return true;

    const words = normQuery.split(/\s+/).filter((w) => w.length > 0);
    return words.length > 1 && words.every((w) => normCombined.includes(w));
  };

  // Section-level matching: when query matches a category name, show that whole section
  const isLaunchSection = () => matches("launch", "hardware", "java", "memory", "ram", "jvm", "window", "maximize", "maximized", "resolution");
  const isGameSection = () => matches("game", "defaults", "instance", "instances", "video", "graphics", "sound", "audio", "controls", "accessibility");
  const isStorageSection = () => matches("storage", "network", "resources", "cache", "concurrency", "download", "write", "api", "disk");
  const isAppearanceSection = () => matches("appearance", "general", "theme", "themes", "dock", "interface", "splash", "notifications", "launcher window");
  const isBehaviorSection = () => matches("behavior", "behaviour", "sync", "integrations", "lifecycle", "companion", "discord", "tray", "logs", "snapshots");
  const isKeybindsSection = () => matches("keybind", "keybinds", "keyboard", "shortcuts", "shortcut", "hotkey", "hotkeys", "bindings");
  const isAboutSection = () => matches("about", "version", "release", "channel", "updates", "update", "license", "privacy", "github", "website");

  // Group-level matchers
  const matchesWindow = () => isLaunchSection() || matches(
    "Window", "Resolution", "Dimensions", "width", "height", "Start Maximized", "maximized", "fullscreen", "monitor"
  );
  const matchesMemory = () => isLaunchSection() || matches(
    "Memory", "RAM", "Maximum RAM", "Maximum memory", "allocation", "adaptive", "heap", "mb", "gb",
    "GC preset", "Garbage collection", "g1gc", "zgc", "shenandoah"
  );
  const matchesJava = () => isLaunchSection() || matches(
    "Java", "jdk", "jre", "runtime", "Managed Java runtime", "distribution", "provider",
    "Adoptium", "Temurin", "Zulu", "Corretto", "System Java", "slots", "location", "detect", "scan", "browse", "install", "8", "17", "21", "25"
  );
  const matchesVideo = () => isGameSection() || matches(
    "Video", "Display", "Rendering", "Max FPS", "fps", "framerate", "VSync", "vertical sync",
    "GUI Scale", "scale", "FOV", "field of view", "Brightness", "gamma"
  );
  const matchesControls = () => isGameSection() || matches(
    "Controls", "Mouse", "Sensitivity", "mouse sensitivity", "Invert", "invert mouse", "Auto-Jump", "autojump", "jump",
    "Accessibility", "Motion", "View Bobbing", "bobbing", "FOV Effects", "effects", "Subtitles", "show subtitles"
  );
  const matchesAudio = () => isGameSection() || matches(
    "Sound", "Audio", "Volume", "Master Volume", "Music Volume", "Weather", "Hostile", "Blocks", "Players", "sound", "music", "master"
  );
  const matchesInstanceOverrides = () => isGameSection() ||
    (instances() || []).some(i => matches(i.name, i.game_version, i.loader.type));

  const matchesStorage = () => isStorageSection() || matches(
    "Storage", "App directory", "App cache", "Shared game data", "Version metadata and loader installers",
    "folder", "path", "directory", "cache", "purge", "clear", "assets", "libraries"
  );
  const matchesPerformance = () => isStorageSection() || matches(
    "Performance", "Concurrency", "Concurrent downloads", "Concurrent writes", "Download speed limit",
    "parallel", "threads", "downloads", "writes", "disk", "speed", "bandwidth", "limit", "throttle", "rate"
  );
  const matchesApis = () => isStorageSection() || matches(
    "Content Platform APIs", "CurseForge", "Modrinth", "API", "token", "key", "access token", "api key", "BYOK", "credential"
  );

  const matchesThemes = () => isAppearanceSection() || matches(
    "Theme", "Themes", "Color Themes", "Appearance", "Neon Aurora", "Emerald", "Inferno", "Stealth", "Deep Ocean", "Void", "palette", "aesthetic"
  );
  const matchesInterface = () => isAppearanceSection() || matches(
    "window size", "window size preset", "preset", "launcher window",
    "dock", "autohide", "auto-hide", "floating dock", "pagination", "page dock", "pagination dock position",
    "notifications", "download notifications", "toast", "toasts", "splash", "boot", "startup", "boot splash"
  );
  const matchesIntegrations = () => isBehaviorSection() || matches(
    "companion", "cape", "in-game cape", "vermeil companion", "companion mod", "discord", "rpc", "rich presence"
  );
  const matchesLifecycle = () => isBehaviorSection() || matches(
    "lifecycle", "system", "tray", "minimize", "close", "popout", "logs", "console",
    "snapshots", "snapshot", "experimental", "force delete", "delete", "confirmation"
  );
  const matchesAbout = () => isAboutSection() || matches(
    "About", "Vermeil", "Version", "Release Channel", "Update channel", "channel", "stable", "experimental",
    "Check for updates", "Manually check for a new version", "auto-update", "auto update",
    "Website", "vermeillauncher.app", "GitHub", "Privacy", "No data is collected", "telemetry", "License", "GPLv3", "Disclaimer"
  );

  const matchesLaunchTab = () => matchesWindow() || matchesMemory() || matchesJava();
  const matchesGameTab = () => matchesVideo() || matchesControls() || matchesAudio() || matchesInstanceOverrides();
  const matchesStorageTab = () => matchesStorage() || matchesPerformance() || matchesApis();
  const matchesAppearanceTab = () => matchesThemes() || matchesInterface();
  const matchesBehaviorTab = () => matchesIntegrations() || matchesLifecycle();
  const matchesKeybinds = () => isKeybindsSection() || KEYBINDS.some(a => matches(a.label, a.description, a.default));

  const hasAnyMatches = () => !isSearching()
    || matchesLaunchTab()
    || matchesGameTab()
    || matchesStorageTab()
    || matchesAppearanceTab()
    || matchesBehaviorTab()
    || matchesKeybinds()
    || matchesAbout();
  const [settings, { refetch, mutate }] = createResource(getSettings);
  const [savedBaseline, setSavedBaseline] = createSignal<LauncherSettings | null>(null);
  const [savingChanges, setSavingChanges] = createSignal(false);
  let ignoreNextSettingsEvent = false;

  // Seed baseline once initial settings finish loading from disk.
  createEffect(() => {
    const s = settings();
    if (s && savedBaseline() === null) {
      setSavedBaseline(structuredClone(s));
    }
  });

  const hasUnsavedChanges = () => {
    const cur = settings();
    const base = savedBaseline();
    if (!cur || !base) return false;
    if (cfKeyDraft() !== null && cfKeyDraft()!.trim() !== (base.curseforge_api_key ?? "")) return true;
    if (modrinthTokenDraft() !== null && modrinthTokenDraft()!.trim() !== (base.modrinth_token ?? "")) return true;
    return JSON.stringify(cur) !== JSON.stringify(base);
  };

  const [appVersion] = createResource(getVersion);
  const [appDirectory] = createResource(getAppDirectory);
  const [systemMemoryMb] = createResource(getSystemMemory);
  const [cacheSize, setCacheSize] = createSignal(0);
  const [purging, setPurging] = createSignal(false);
  const [sharedDataSize, setSharedDataSize] = createSignal(0);
  const [purgingShared, setPurgingShared] = createSignal(false);
  const [checkingUpdate, setCheckingUpdate] = createSignal(false);

  // Video settings read straight from the resource — `updateSetting` mutates it
  // optimistically (see below), so reads are always the latest value, no
  // separate mirror to drift out of sync. Only valid inside `<Show when={settings()}>`.
  type VS = LauncherSettings["video_settings"];
  const vs = (): VS => settings()!.video_settings;

  // Sync external updates (in-game options.txt sync, explicit cloud restore,
  // or Java runtime installs) without clobbering unsaved user edits.
  onMount(() => {
    let unlistenVideo: (() => void) | undefined;
    let unlistenCloud: (() => void) | undefined;
    let cancelled = false;

    const refreshFromDisk = async () => {
      const fresh = await refetch();
      if (fresh) setSavedBaseline(structuredClone(fresh));
    };

    listen<VS>("video-settings-synced", (e) => {
      if (hasUnsavedChanges()) return;
      const cur = settings();
      if (cur) {
        const next = { ...cur, video_settings: e.payload };
        mutate(next);
        setSavedBaseline(structuredClone(next));
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenVideo = fn;
    });

    listen("cloud-settings-synced", () => {
      if (!hasUnsavedChanges()) {
        void refreshFromDisk();
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenCloud = fn;
    });

    const onSettingsChanged = () => {
      if (ignoreNextSettingsEvent) {
        ignoreNextSettingsEvent = false;
        return;
      }
      if (!hasUnsavedChanges()) {
        void refreshFromDisk();
      }
    };
    window.addEventListener("vermeil-settings-changed", onSettingsChanged);

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && hasUnsavedChanges()) {
        e.preventDefault();
        void handleSaveChanges();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    onCleanup(() => {
      cancelled = true;
      unlistenVideo?.();
      unlistenCloud?.();
      window.removeEventListener("vermeil-settings-changed", onSettingsChanged);
      window.removeEventListener("keydown", onKeyDown);
    });
  });

  // Same optimistic-display pattern for the concurrency sliders. Without
  // these, the displayed number lags the thumb because the read source
  // (`settings()!.concurrent_*`) only refreshes after the save+refetch
  // round-trip completes.
  const [dlDraft, setDlDraft] = createSignal<number | null>(null);
  const [wrDraft, setWrDraft] = createSignal<number | null>(null);
  const [speedDraft, setSpeedDraft] = createSignal<number | null>(null);
  const dlValue = (): number => dlDraft() ?? Math.min(settings()?.concurrent_downloads ?? 10, 20);
  const wrValue = (): number => wrDraft() ?? settings()?.concurrent_writes ?? 10;
  const speedValue = (): number => speedDraft() ?? settings()?.download_speed_limit_mb ?? 0;
  createEffect(() => {
    const s = settings();
    const d = dlDraft();
    if (s && d !== null && Math.min(s.concurrent_downloads, 20) === d) setDlDraft(null);
  });
  createEffect(() => {
    const s = settings();
    const w = wrDraft();
    if (s && w !== null && s.concurrent_writes === w) setWrDraft(null);
  });
  createEffect(() => {
    const s = settings();
    const sp = speedDraft();
    if (s && sp !== null && (s.download_speed_limit_mb ?? 0) === sp) setSpeedDraft(null);
  });

  // Java location finder — populated by `runDetect()` and re-run on demand.
  // The four "slots" (8/17/21/25) cover every Minecraft version that exists.
  // Anything missing falls back to auto-detection / auto-install at launch.

  /** Best detected install for a given major, used as the path display fallback. */
  const detectionFor = (major: number): JavaInstall | undefined =>
    javaDetections().find(i => i.major === major);
  /** Resolved path for a given major: user override beats detection. */
  const javaPathFor = (major: number): string => {
    const userSet = settings()?.java_paths?.[major];
    if (userSet) return userSet;
    return detectionFor(major)?.path ?? "";
  };
  /** Detection metadata matching the currently active path for a major. */
  const activeDetectionFor = (major: number): JavaInstall | undefined => {
    const current = javaPathFor(major);
    if (current) {
      const exact = javaDetections().find((i) => i.path === current);
      if (exact) return exact;
    }
    return detectionFor(major);
  };
  /** Compact tail-preserving path display so the JDK directory + binary stay legible. */
  const compactJavaPath = (p: string): string => {
    const parts = p.split(/[\\/]/).filter(Boolean);
    if (parts.length <= 4) return p;
    const sep = p.includes("\\") ? "\\" : "/";
    return `…${sep}${parts.slice(-4).join(sep)}`;
  };
  const [scanningAllJava, setScanningAllJava] = createSignal(false);
  const [editingJavaMajor, setEditingJavaMajor] = createSignal<number | null>(null);
  const readyJavaCount = () => JAVA_SLOTS.filter((m) => Boolean(javaPathFor(m))).length;

  // Chooser-modal state. When `Detect` finds more than one matching JRE for
  // a major, we surface this modal so the user picks one explicitly instead
  // of silently auto-selecting the first by source priority. Single matches
  // still auto-apply — no popup for the obvious case.
  const [chooser, setChooser] = createSignal<{ major: number; options: JavaInstall[] } | null>(null);

  /** Apply a detected install: persist, refetch settings, toast. */
  const applyDetection = async (major: number, install: JavaInstall) => {
    await setJavaPath(major, install.path);
    await refetch();
    setJavaDetections((prev) => {
      const without = prev.filter((i) => i.path !== install.path);
      return [...without, install];
    });
    showToast({ title: `Java ${major} set`, message: install.path, type: "success" });
  };

  const runDetect = async (major?: number) => {
    if (major !== undefined) setJavaSlotBusy(major, "detect");
    else setScanningAllJava(true);
    try {
      const found = await detectJavaInstallations();
      setJavaDetections(found);
      if (major !== undefined) {
        const matches = found.filter((i) => i.major === major);
        if (matches.length === 0) {
          showToast({ title: `Java ${major} not found`, message: "Try Install or Browse manually.", type: "info" });
        } else if (matches.length === 1) {
          await applyDetection(major, matches[0]);
        } else {
          // Multiple matches — let the user pick. The chooser handles the
          // apply step itself via `onPick`.
          setChooser({ major, options: matches });
        }
      } else {
        showToast({ title: `Found ${found.length} Java install${found.length === 1 ? "" : "s"}`, type: "success" });
      }
    } catch (e) {
      showToast({ title: "Detection failed", message: String(e), type: "error" });
    } finally {
      if (major !== undefined) setJavaSlotBusy(major, null);
      else setScanningAllJava(false);
    }
  };

  const runDelete = async (major: number) => {
    setJavaSlotBusy(major, "delete");
    try {
      const deletedDir = await deleteJavaInstall(major);
      await refetch();
      // Path-scoped cache invalidation: only drop detections inside the
      // directory we just removed. Filtering by `major` would also wipe an
      // unrelated user JDK for the same major (Oracle / Microsoft / etc.),
      // hiding it from the slot until the next full re-detect.
      setJavaDetections((prev) => prev.filter((i) => !i.path.startsWith(deletedDir)));
      showToast({ title: `Java ${major} removed`, message: "Vermeil's downloaded copy was deleted.", type: "success" });
    } catch (e) {
      showToast({ title: `Java ${major} delete failed`, message: String(e), type: "error" });
    } finally {
      setJavaSlotBusy(major, null);
    }
  };

  const runInstall = async (major: number) => {
    if (javaBusy()[major]) return;

    const runtime = settings()?.java_runtime === "auto" ? "adoptium" : (settings()?.java_runtime || "adoptium");
    const distroName = javaVendorShortName(runtime);
    const ownerName = javaVendorOwner(runtime);
    const dlId = trackDownload(`Java ${major} (${distroName})`, "java", {
      gameVersion: `Java ${major}`,
      versionNumber: `JDK ${major}`,
      author: ownerName,
    });

    javaQueue.push({ major, dlId, distroName, ownerName });

    if (isProcessingJavaQueue) {
      setJavaSlotBusy(major, "queued");
      showToast({
        title: `Java ${major} queued`,
        message: `Added to download queue (#${javaQueue.length})`,
        type: "info",
      });
    } else {
      processJavaQueue();
    }
  };

  const runBrowse = async (major: number) => {
    setJavaSlotBusy(major, "browse");
    try {
      const isWin = navigator.userAgent.includes("Windows");
      const picked = await openFileDialog({
        multiple: false,
        directory: false,
        filters: isWin
          ? [{ name: "Java executable", extensions: ["exe"] }]
          : [],
      });
      if (!picked) return;
      const path = typeof picked === "string" ? picked : (picked as { path: string }).path;
      const install = await validateJavaPath(path);
      if (install.major !== major) {
        showToast({
          title: `That's Java ${install.major}, not ${major}`,
          message: "Pick a JRE matching the requested major version.",
          type: "warning",
        });
        return;
      }
      await setJavaPath(major, install.path);
      await refetch();
      setJavaDetections(prev => {
        const without = prev.filter(i => i.path !== install.path);
        return [...without, install];
      });
      showToast({ title: `Java ${major} updated`, message: install.path, type: "success" });
    } catch (e) {
      showToast({ title: "Browse failed", message: String(e), type: "error" });
    } finally {
      setJavaSlotBusy(major, null);
    }
  };

  onMount(() => {
    // Run independent disk & Java checks concurrently so opening Settings never
    // blocks sequentially behind recursive cache/asset walks.
    getCacheSize().then(setCacheSize).catch(() => {});
    getSharedGameDataSize().then(setSharedDataSize).catch(() => {});
    pruneInvalidJavaPaths()
      .then(async (cleared) => {
        if (cleared.length > 0) {
          invalidateIpcCache("settings");
          await refetch();
          for (const m of cleared) {
            showToast({
              title: `Java ${m} path cleared`,
              message: "The previous file no longer exists on disk.",
              type: "info",
            });
          }
        }
      })
      .catch((e) => {
        console.error("Java path prune failed:", e);
      });
    // Reuse module-level detections on revisit; manual Scan refreshes on demand.
    if (javaDetections().length === 0) {
      detectJavaInstallations().then(setJavaDetections).catch(() => {});
    }
  });

  const formatCacheSize = () => (cacheSize() / (1024 * 1024)).toFixed(1);
  const formatSharedDataSize = () => {
    const bytes = sharedDataSize();
    if (bytes >= 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(1)} MB`;
  };

  const handlePurgeCache = async () => {
    setPurging(true);
    try {
      await purgeCache();
      setCacheSize(0);
      await Promise.all([refetchInstances(), loadFavorites()]);
    } catch (e) { console.error(e); }
    finally { setPurging(false); }
  };

  const handlePurgeSharedData = async () => {
    const instCount = (instances() || []).length;
    if (instCount > 0) {
      const ok = window.confirm(
        `You have ${instCount} installed instance${instCount === 1 ? "" : "s"}. Cleaning shared game assets and libraries will require Minecraft to re-download them the next time you play.\n\nAre you sure you want to clean shared game data?`
      );
      if (!ok) return;
    }
    setPurgingShared(true);
    try {
      const freed = await purgeSharedGameData();
      setSharedDataSize(0);
      try { setCacheSize(await getCacheSize()); } catch {}
      const freedMb = (freed / (1024 * 1024)).toFixed(0);
      showToast({
        title: "Shared game data cleaned",
        message: `Freed ${freedMb} MB of shared assets and libraries.`,
        type: "success",
      });
    } catch (e) {
      console.error(e);
      showToast({
        title: "Failed to clean shared data",
        message: String(e),
        type: "error",
      });
    } finally {
      setPurgingShared(false);
    }
  };

  const handleManualUpdateCheck = async () => {
    if (checkingUpdate()) return;
    setCheckingUpdate(true);
    try {
      await checkForUpdates(
        false,
        activeChannel() === "experimental" || (activeChannel() === "stable" && isCurrentExperimental()),
        activeChannel(),
      );
    } catch (e) {
      console.error(e);
    } finally {
      setCheckingUpdate(false);
    }
  };

  // Adaptive RAM defaults — mirrors `services::memory::default_max_for_system`
  // and `default_min_for_system` so the Settings UI can show real numbers in
  // placeholders without an extra IPC round trip. **PARALLEL SURFACE**: if
  // either Rust function changes its constants, update this too.
  const adaptiveDefaultMax = (systemMb: number): number => {
    if (!systemMb) return 4096;
    const [reserve, pct] = systemMb <= 4096
      ? [1536, 0.70]
      : systemMb <= 8192
        ? [2048, 0.80]
        : systemMb <= 16384
          ? [4096, 0.75]
          : [6144, 0.65];
    const usable = Math.max(0, systemMb - reserve);
    const aligned = Math.floor(Math.floor(usable * pct) / 256) * 256;
    return Math.max(1024, Math.min(aligned, 12288));
  };

  /** Format MB as "X.X GB" matching the rest of the launcher's memory text. */
  const formatMemoryGb = (mb: number): string => {
    const gb = mb / 1024;
    return `${gb.toFixed(gb < 10 ? 1 : 0).replace(/\.0$/, "")} GB`;
  };

  const applyVisualPreview = (s: LauncherSettings, prev?: LauncherSettings | null) => {
    if (!prev || s.theme !== prev.theme) {
      applyTheme(s.theme);
    }
    if (!prev || s.download_toasts !== prev.download_toasts) {
      setDownloadToastsEnabled(s.download_toasts);
    }
    if (!prev || s.auto_hide_dock !== prev.auto_hide_dock) {
      setAutoHideDockSetting(s.auto_hide_dock);
    }
    if (!prev || s.pagination_position !== prev.pagination_position) {
      setPaginationPosition((s.pagination_position || "bottom") as "bottom" | "left" | "right");
    }
    if (prev && s.window_size_preset !== prev.window_size_preset) {
      setWindowPreset(s.window_size_preset ?? "1100x720");
    }
  };

  // If user leaves Settings with unsaved previewed theme/dock edits, revert live preview
  // so visible launcher state always matches what is actually persisted on disk.
  onCleanup(() => {
    const base = savedBaseline();
    const cur = settings();
    if (base && cur && JSON.stringify(cur) !== JSON.stringify(base)) {
      applyVisualPreview(base, cur);
    }
  });

  const handleSaveChanges = async () => {
    const current = settings();
    const base = savedBaseline();
    if (!current || savingChanges()) return;

    const toSave: LauncherSettings = {
      ...current,
      curseforge_api_key: cfKeyDraft() !== null ? cfKeyDraft()!.trim() : current.curseforge_api_key,
      modrinth_token: modrinthTokenDraft() !== null ? modrinthTokenDraft()!.trim() : current.modrinth_token,
    };

    setSavingChanges(true);
    try {
      await saveSettings(toSave);
      setCfKeyDraft(null);
      setModrinthTokenDraft(null);
      mutate(toSave);
      setSavedBaseline(structuredClone(toSave));
      ignoreNextSettingsEvent = true;
      await applyRuntimeSettings(toSave);

      if (base && base.gc_preset !== toSave.gc_preset) {
        window.dispatchEvent(new CustomEvent("vermeil-gc-preset-changed"));
      }
      showToast({
        title: "Settings saved",
        message: cloudConnected()
          ? "Saved locally and syncing to Google Cloud."
          : "Your preferences have been saved.",
        type: "success",
        autoCloseMs: 2600,
      });
    } catch (e) {
      console.error("Failed to save settings:", e);
      showToast({
        title: "Save failed",
        message: String(e),
        type: "error",
      });
    } finally {
      setSavingChanges(false);
    }
  };

  const handleDiscardChanges = () => {
    const base = savedBaseline();
    const cur = settings();
    if (!base) return;
    const restored = structuredClone(base);
    mutate(restored);
    setDlDraft(null);
    setWrDraft(null);
    setSpeedDraft(null);
    setCfKeyDraft(null);
    setModrinthTokenDraft(null);
    applyVisualPreview(restored, cur);
  };

  const updateSetting = async <K extends keyof LauncherSettings>(key: K, value: LauncherSettings[K]) => {
    const current = settings();
    if (!current) return;
    const updated = { ...current, [key]: value };
    // Stage change locally in the draft; persisted atomically when user clicks Save Changes.
    mutate(updated);
    applyVisualPreview(updated, current);
  };

  const [showRollbackConfirmModal, setShowRollbackConfirmModal] = createSignal(false);
  const isCurrentExperimental = () => {
    const v = appVersion();
    return Boolean(v && (v.includes("-") || v.toLowerCase().includes("exp")));
  };
  const activeChannel = () =>
    settings()?.update_channel || (isCurrentExperimental() ? "experimental" : "stable");

  const handleChannelSwitch = async (target: "stable" | "experimental") => {
    const current = activeChannel();
    if (current === target) return;

    if (target === "stable" && isCurrentExperimental()) {
      setShowRollbackConfirmModal(true);
      return;
    }

    await updateSetting("update_channel", target);
    showToast({
      title: "Update channel changed",
      message: `Now tracking the ${target === "experimental" ? "Experimental" : "Stable"} channel.`,
      type: "info",
      autoCloseMs: 3000,
    });
    checkForUpdates(false, false, target).catch(() => {});
  };

  const confirmRollbackToStable = async () => {
    setShowRollbackConfirmModal(false);
    await updateSetting("update_channel", "stable");
    showToast({
      title: "Checking for rollback",
      message: "Querying the Stable channel for the latest verified release...",
      type: "info",
      autoCloseMs: 4000,
    });
    checkForUpdates(false, true, "stable").catch(() => {});
  };

  // Patch helper for video_settings: merges onto the current resource value and
  // writes through `updateSetting` (which mutates optimistically, so the slider
  // tracks the thumb live with no separate mirror).
  const updateVideoSettings = (patch: Partial<VS>) => {
    const cur = settings()?.video_settings;
    if (!cur) return;
    updateSetting("video_settings", { ...cur, ...patch });
  };

  // Content Platform API Credentials state
  const [showCfKey, setShowCfKey] = createSignal(false);
  const [showModrinthToken, setShowModrinthToken] = createSignal(false);
  const [cfKeyDraft, setCfKeyDraft] = createSignal<string | null>(null);
  const [modrinthTokenDraft, setModrinthTokenDraft] = createSignal<string | null>(null);
  const [testingCf, setTestingCf] = createSignal(false);
  const [testingModrinth, setTestingModrinth] = createSignal(false);
  const [cfTestResult, setCfTestResult] = createSignal<ApiKeyTestResult | null>(null);
  const [modrinthTestResult, setModrinthTestResult] = createSignal<ApiKeyTestResult | null>(null);

  let cfFeedbackTimer: ReturnType<typeof setTimeout> | undefined;
  let modrinthFeedbackTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (cfFeedbackTimer) clearTimeout(cfFeedbackTimer);
    if (modrinthFeedbackTimer) clearTimeout(modrinthFeedbackTimer);
  });

  const currentCfKey = () => (cfKeyDraft() !== null ? cfKeyDraft()! : (settings()?.curseforge_api_key ?? ""));
  const currentModrinthToken = () => (modrinthTokenDraft() !== null ? modrinthTokenDraft()! : (settings()?.modrinth_token ?? ""));

  const isCfFeedback = () => testingCf() || cfTestResult() !== null;
  const cfInputValue = () => {
    if (testingCf()) return "Testing connection...";
    if (cfTestResult()) return cfTestResult()!.message;
    return currentCfKey();
  };
  const cfInputClass = () => {
    const base = "api-credential-input";
    if (testingCf()) return `${base} api-credential-input--testing`;
    if (cfTestResult()) {
      return `${base} ${cfTestResult()!.success ? "api-credential-input--success" : "api-credential-input--error"}`;
    }
    return base;
  };
  const clearCfFeedback = () => {
    if (cfFeedbackTimer) clearTimeout(cfFeedbackTimer);
    if (cfTestResult()) setCfTestResult(null);
  };

  const isModrinthFeedback = () => testingModrinth() || modrinthTestResult() !== null;
  const modrinthInputValue = () => {
    if (testingModrinth()) return "Testing connection...";
    if (modrinthTestResult()) return modrinthTestResult()!.message;
    return currentModrinthToken();
  };
  const modrinthInputClass = () => {
    const base = "api-credential-input";
    if (testingModrinth()) return `${base} api-credential-input--testing`;
    if (modrinthTestResult()) {
      return `${base} ${modrinthTestResult()!.success ? "api-credential-input--success" : "api-credential-input--error"}`;
    }
    return base;
  };
  const clearModrinthFeedback = () => {
    if (modrinthFeedbackTimer) clearTimeout(modrinthFeedbackTimer);
    if (modrinthTestResult()) setModrinthTestResult(null);
  };

  const commitCfKey = async () => {
    if (cfKeyDraft() === null) return;
    const next = cfKeyDraft()!.trim();
    if (next === (settings()?.curseforge_api_key ?? "")) {
      setCfKeyDraft(null);
      return;
    }
    await updateSetting("curseforge_api_key", next);
    setCfKeyDraft(null);
  };

  const commitModrinthToken = async () => {
    if (modrinthTokenDraft() === null) return;
    const next = modrinthTokenDraft()!.trim();
    if (next === (settings()?.modrinth_token ?? "")) {
      setModrinthTokenDraft(null);
      return;
    }
    await updateSetting("modrinth_token", next);
    setModrinthTokenDraft(null);
  };

  const handleTestCf = async () => {
    if (cfFeedbackTimer) clearTimeout(cfFeedbackTimer);
    await commitCfKey();
    setTestingCf(true);
    setCfTestResult(null);
    try {
      const key = (currentCfKey() || "").trim();
      const res = await testCurseforgeKey(key || null);
      setCfTestResult(res);
    } catch (e) {
      setCfTestResult({ success: false, message: String(e) });
    } finally {
      setTestingCf(false);
      cfFeedbackTimer = setTimeout(() => {
        setCfTestResult(null);
      }, 3500);
    }
  };

  const handleResetCf = async () => {
    if (cfFeedbackTimer) clearTimeout(cfFeedbackTimer);
    setCfKeyDraft(null);
    setCfTestResult(null);
    await updateSetting("curseforge_api_key", "");
    showToast({
      title: "CurseForge Key Reset",
      message: "Reverted to built-in default key",
      type: "info",
    });
  };

  const handleTestModrinth = async () => {
    if (modrinthFeedbackTimer) clearTimeout(modrinthFeedbackTimer);
    await commitModrinthToken();
    setTestingModrinth(true);
    setModrinthTestResult(null);
    try {
      const token = (currentModrinthToken() || "").trim();
      const res = await testModrinthToken(token || null);
      setModrinthTestResult(res);
    } catch (e) {
      setModrinthTestResult({ success: false, message: String(e) });
    } finally {
      setTestingModrinth(false);
      modrinthFeedbackTimer = setTimeout(() => {
        setModrinthTestResult(null);
      }, 3500);
    }
  };

  const handleClearModrinth = async () => {
    if (modrinthFeedbackTimer) clearTimeout(modrinthFeedbackTimer);
    setModrinthTokenDraft(null);
    setModrinthTestResult(null);
    await updateSetting("modrinth_token", "");
    showToast({
      title: "Modrinth Token Cleared",
      message: "Switched to public unauthenticated access",
      type: "info",
    });
  };

  const openInstanceOptions = (id: string) => {
    setActiveInstanceId(id);
    setInitialInstanceTab("settings");
    setActiveScreen("mods");
  };

  const selectTab = (next: SettingsTab) => {
    setTab(next);
    setSearch("");
    canvasRef?.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <div class="screen-enter settings-screen-container">
      <div class="settings-rail-shell">
        {/* ═══ LEFT OBSIDIAN RAIL ═══ */}
        <aside class="settings-rail" aria-label="Settings navigation">
          <div class="settings-rail-search">
            <span class="settings-rail-search-icon">
              <IconSearch />
            </span>
            <input
              type="text"
              class="settings-rail-search-input"
              placeholder="Search settings..."
              value={search()}
              onInput={(e) => setSearch(e.currentTarget.value)}
            />
            <Show when={search()}>
              <button
                type="button"
                class="settings-rail-search-clear tip-below tip-right"
                onClick={() => setSearch("")}
                data-tip="Clear search"
                aria-label="Clear search"
              >
                <IconX />
              </button>
            </Show>
          </div>

          <div class="settings-rail-group">
            <div class="settings-rail-group-label">Minecraft</div>
            <button
              type="button"
              class={`settings-rail-item ${tab() === "launch" && !isSearching() ? "active" : ""}`}
              onClick={() => selectTab("launch")}
            >
              <span class="settings-rail-item-left">
                <IconCpu />
                <span>Launch &amp; Hardware</span>
              </span>
              <span class="settings-rail-meta">RAM</span>
            </button>
            <button
              type="button"
              class={`settings-rail-item ${tab() === "game" && !isSearching() ? "active" : ""}`}
              onClick={() => selectTab("game")}
            >
              <span class="settings-rail-item-left">
                <IconMonitor />
                <span>Game Defaults</span>
              </span>
              <span class="settings-rail-meta">17</span>
            </button>
            <button
              type="button"
              class={`settings-rail-item ${tab() === "storage" && !isSearching() ? "active" : ""}`}
              onClick={() => selectTab("storage")}
            >
              <span class="settings-rail-item-left">
                <IconHardDrive />
                <span>Storage &amp; Network</span>
              </span>
            </button>
          </div>

          <div class="settings-rail-group">
            <div class="settings-rail-group-label">Launcher</div>
            <button
              type="button"
              class={`settings-rail-item ${tab() === "appearance" && !isSearching() ? "active" : ""}`}
              onClick={() => selectTab("appearance")}
            >
              <span class="settings-rail-item-left">
                <IconPalette />
                <span>Appearance</span>
              </span>
            </button>
            <button
              type="button"
              class={`settings-rail-item ${tab() === "behavior" && !isSearching() ? "active" : ""}`}
              onClick={() => selectTab("behavior")}
            >
              <span class="settings-rail-item-left">
                <IconPuzzle />
                <span>Behavior &amp; Sync</span>
              </span>
            </button>
            <button
              type="button"
              class={`settings-rail-item ${tab() === "keybinds" && !isSearching() ? "active" : ""}`}
              onClick={() => selectTab("keybinds")}
            >
              <span class="settings-rail-item-left">
                <IconBolt />
                <span>Keybinds</span>
              </span>
              <span class="settings-rail-meta">{KEYBINDS.length}</span>
            </button>
          </div>

          <div class="settings-rail-group">
            <div class="settings-rail-group-label">System</div>
            <button
              type="button"
              class={`settings-rail-item ${tab() === "about" && !isSearching() ? "active" : ""}`}
              onClick={() => selectTab("about")}
            >
              <span class="settings-rail-item-left">
                <IconInfo />
                <span>About</span>
              </span>
              <Show when={appVersion()}>
                <span class="settings-rail-meta">v{appVersion()}</span>
              </Show>
            </button>
          </div>
        </aside>

        {/* ═══ RIGHT SCROLLING SETTINGS PANE ═══ */}
        <div ref={canvasRef} class="settings-pane">
          <Show when={isSearching()}>
            <div class="settings-search-banner">
              <span>Filtering all settings for <strong>"{search()}"</strong></span>
              <button type="button" class="btn btn--sm" onClick={() => setSearch("")}>Clear</button>
            </div>
          </Show>

          <Show when={settings()}>
            {/* ═══════════════════════════════════════════════════════════════
                1. LAUNCH & HARDWARE (Window, RAM, GC, Managed Java) — TOP PRIORITY
                ═══════════════════════════════════════════════════════════════ */}
            <Show when={isSearching() ? matchesLaunchTab() : tab() === "launch"}>
              <Show when={!isSearching()}>
                <div class="settings-pane-header">
                  <div>
                    <div class="settings-pane-title">Launch &amp; Hardware</div>
                    <div class="settings-pane-subtitle">Window startup, memory ceiling, garbage collector, and Java runtimes</div>
                  </div>
                </div>
              </Show>

              {/* Window & Display Startup */}
              <Show when={!isSearching() || matchesWindow()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Window &amp; Display Startup</span>
                    <span class="settings-group-hint">Applied before the game opens</span>
                  </div>
                  <div class="settings-surface">
                    <Show when={isLaunchSection() || matches("maximized", "start maximized", "fullscreen", "monitor")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateVideoSettings({ start_maximized: !vs().start_maximized })}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Start maximized</span>
                          <span class="setting-desc">Launch filled to monitor natively on frame 0 without fullscreen mode</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={!!vs().start_maximized}
                            onChange={(val) => updateVideoSettings({ start_maximized: val })}
                            aria-label="Start maximized"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isLaunchSection() || matches("resolution", "window size", "dimensions", "width", "height")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Windowed resolution</span>
                          <span class="setting-desc">
                            {vs().start_maximized
                              ? "Restore size used when unmaximizing the game window"
                              : "Initial Minecraft window dimensions on launch"}
                          </span>
                        </div>
                        <div class="setting-control">
                          <Dropdown
                            value={vs().window_width && vs().window_height ? `${vs().window_width}x${vs().window_height}` : "1280x720"}
                            options={[
                              { value: "1280x720", label: "1280 × 720" },
                              { value: "1366x768", label: "1366 × 768" },
                              { value: "1600x900", label: "1600 × 900" },
                              { value: "1920x1080", label: "1920 × 1080" },
                              { value: "2560x1440", label: "2560 × 1440" },
                              { value: "3840x2160", label: "3840 × 2160" },
                            ]}
                            onChange={(val) => {
                              const [w, h] = val.split("x").map(Number);
                              updateVideoSettings({ window_width: w, window_height: h });
                            }}
                          />
                        </div>
                      </div>
                    </Show>
                  </div>
                </section>
              </Show>

              {/* Memory & JVM Engine */}
              <Show when={!isSearching() || matchesMemory()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Memory &amp; JVM Engine</span>
                    <Show when={systemMemoryMb()}>
                      <span class="settings-group-hint">{formatMemoryGb(systemMemoryMb()!)} system RAM detected</span>
                    </Show>
                  </div>
                  <div class="settings-surface">
                    <Show when={isLaunchSection() || matches("maximum ram", "ram", "memory", "adaptive ceiling", "heap", "mb", "gb")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Maximum RAM</span>
                          <span class="setting-desc">Adaptive memory ceiling allocated to Minecraft</span>
                        </div>
                        <div class="setting-control">
                          <Dropdown
                            value={String(settings()!.adaptive_ram_max_mb || 0)}
                            options={(() => {
                              const sysMb = systemMemoryMb() || 0;
                              const auto = adaptiveDefaultMax(sysMb);
                              return [
                                { value: "0", label: `Auto (${formatMemoryGb(auto)})` },
                                { value: "2048", label: "2 GB" },
                                { value: "3072", label: "3 GB" },
                                { value: "4096", label: "4 GB" },
                                { value: "6144", label: "6 GB" },
                                { value: "8192", label: "8 GB" },
                                { value: "10240", label: "10 GB" },
                                { value: "12288", label: "12 GB" },
                                { value: "14336", label: "14 GB" },
                                { value: "16384", label: "16 GB" },
                              ];
                            })()}
                            onChange={(val) => {
                              updateSetting("adaptive_ram_max_mb", parseInt(val) || 0);
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isLaunchSection() || matches("gc preset", "garbage collection", "g1gc", "zgc", "shenandoah")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">GC preset</span>
                          <span class="setting-desc">
                            {settings()!.gc_preset === "zgc"
                              ? "Generational ZGC (High-End, Java 21+)"
                              : settings()!.gc_preset === "shenandoah"
                              ? "Adaptive Shenandoah (Low-Latency, Java 12+)"
                              : "Client-Tuned G1GC (Low & Mid-End, Java 8/17)"}
                          </span>
                        </div>
                        <div class="setting-control">
                          <Dropdown
                            value={settings()!.gc_preset}
                            options={[
                              { value: "g1gc", label: "G1GC (Recommended)" },
                              { value: "zgc", label: "ZGC (Generational · 21+)" },
                              { value: "shenandoah", label: "Shenandoah (Adaptive)" },
                            ]}
                            onChange={(val) => updateSetting("gc_preset", val)}
                          />
                        </div>
                      </div>
                    </Show>
                  </div>
                </section>
              </Show>

              {/* Java Runtimes — Unified Provider + Flush-Banded Era Roster */}
              <Show when={!isSearching() || matchesJava()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Java Runtimes</span>
                    <span class="settings-group-hint">
                      {readyJavaCount()} of {JAVA_SLOTS.length} ready · Auto-matched per Minecraft era
                    </span>
                  </div>
                  <div class="settings-surface">
                    {/* Unified Provider & System Scan Band */}
                    <div class="settings-list-row java-provider-row">
                      <div class="setting-info">
                        <span class="setting-name">Distribution provider</span>
                        <span class="setting-desc">
                          {settings()!.java_runtime === "zulu"
                            ? "Azul Zulu — used for installs and auto-provisioning"
                            : settings()!.java_runtime === "corretto"
                            ? "Amazon Corretto — used for installs and auto-provisioning"
                            : "Eclipse Adoptium (Temurin) — used for installs and auto-provisioning"}
                        </span>
                      </div>
                      <div class="setting-control java-provider-controls">
                        <Dropdown
                          value={settings()!.java_runtime === "auto" ? "adoptium" : settings()!.java_runtime}
                          options={[
                            { value: "adoptium", label: "Adoptium (Temurin)" },
                            { value: "zulu", label: "Azul Zulu" },
                            { value: "corretto", label: "Amazon Corretto" },
                          ]}
                          onChange={(val) => updateSetting("java_runtime", val)}
                        />
                        <button
                          type="button"
                          class="btn btn--neutral java-scan-btn tip-right"
                          onClick={() => runDetect()}
                          disabled={scanningAllJava()}
                          data-tip="Scan system for installed JDKs"
                        >
                          <IconReload class={scanningAllJava() ? "icon-spin" : undefined} />
                          <span>{scanningAllJava() ? "Scanning…" : "Scan"}</span>
                        </button>
                      </div>
                    </div>

                    {/* Flush-Banded Runtime Roster */}
                    <div class="java-roster">
                      <For each={JAVA_SLOTS}>
                        {(major) => {
                          const path = () => javaPathFor(major);
                          const installed = () => Boolean(path());
                          const det = () => activeDetectionFor(major);
                          const busy = () => javaBusy()[major] ?? null;
                          const targetDistro = () =>
                            settings()!.java_runtime === "auto" ? "adoptium" : settings()!.java_runtime;
                          const currentVendor = () => detectJavaVendor(path(), det()?.full_version);
                          const isSameVendor = () => installed() && currentVendor() === targetDistro();
                          const ownsCurrent = () => {
                            const p = path();
                            if (!p) return false;
                            return javaDetections().some((i) => i.path === p && i.is_vermeil_managed);
                          };
                          const vendorDisplay = () => {
                            const v = currentVendor();
                            if (v !== "unknown") return javaVendorFullName(v);
                            return det()?.full_version ? "Custom JDK" : "Custom executable";
                          };
                          const eraLabel = () => {
                            switch (major) {
                              case 25: return "Minecraft 26.x+";
                              case 21: return "Minecraft 1.20.5 – 1.21.x";
                              case 17: return "Minecraft 1.18 – 1.20.4";
                              case 8: return "Minecraft 1.8.9 – 1.16";
                              default: return "";
                            }
                          };
                          return (
                            <div class={`java-row ${installed() ? "java-row--ready" : "java-row--missing"}`}>
                              {/* Left: Era Identity & Status LED */}
                              <div class="java-row-era">
                                <div class="java-row-era-head">
                                  <span
                                    class={`java-led ${installed() ? "java-led--ready" : "java-led--missing"}`}
                                    aria-hidden="true"
                                  />
                                  <span class="java-row-title">Java {major}</span>
                                </div>
                                <span class="java-row-era-sub">{eraLabel()}</span>
                              </div>

                              {/* Middle: Runtime Readout or Inline Path Input */}
                              <div class="java-row-detail">
                                <Show
                                  when={editingJavaMajor() === major}
                                  fallback={
                                    <Show
                                      when={installed()}
                                      fallback={
                                        <div class="java-row-empty">
                                          <span class="java-row-empty-title">Not installed</span>
                                          <button
                                            type="button"
                                            class="java-row-path-btn java-row-path-btn--empty"
                                            onClick={() => setEditingJavaMajor(major)}
                                            disabled={busy() !== null}
                                          >
                                            Auto-downloads on launch · click to set path manually
                                          </button>
                                        </div>
                                      }
                                    >
                                      <div class="java-row-summary">
                                        <span class="java-row-vendor">{vendorDisplay()}</span>
                                        <Show when={det()?.full_version}>
                                          <span class="java-row-ver">{det()!.full_version}</span>
                                        </Show>
                                        <span
                                          class={`java-origin-tag ${ownsCurrent() ? "java-origin-tag--managed" : ""}`}
                                        >
                                          {ownsCurrent() ? "Managed" : "System"}
                                        </span>
                                        <Show when={det()?.arch}>
                                          <span class="java-row-arch">{det()!.arch}</span>
                                        </Show>
                                      </div>
                                      <button
                                        type="button"
                                        class="java-row-path-btn"
                                        onClick={() => setEditingJavaMajor(major)}
                                        disabled={busy() !== null}
                                      >
                                        {compactJavaPath(path())}
                                      </button>
                                    </Show>
                                  }
                                >
                                  <JavaPathInput
                                    major={major}
                                    value={path()}
                                    placeholder={`Paste or enter Java ${major} executable path`}
                                    disabled={busy() !== null}
                                    autoFocus
                                    onDone={() => setEditingJavaMajor(null)}
                                    onCommit={async (newPath) => {
                                      await refetch();
                                      if (newPath) {
                                        try {
                                          const install = await validateJavaPath(newPath);
                                          setJavaDetections(prev => {
                                            const without = prev.filter(i => i.path !== install.path);
                                            return [...without, install];
                                          });
                                        } catch {
                                          // Already toasted by JavaPathInput on the unhappy path.
                                        }
                                      }
                                    }}
                                  />
                                </Show>
                              </div>

                              {/* Right: Compact Action Cluster (strict 26px height parity) */}
                              <div class="java-row-actions">
                                <button
                                  type="button"
                                  class="btn btn--sm btn--neutral java-row-cta tip-right"
                                  onClick={() => runInstall(major)}
                                  disabled={busy() !== null}
                                  data-tip={javaActionButtonTip(
                                    installed(),
                                    path(),
                                    det()?.full_version,
                                    targetDistro(),
                                    major,
                                    ownsCurrent()
                                  )}
                                >
                                  <Show when={isSameVendor()} fallback={<IconDownload />}>
                                    <IconReload class={busy() === "install" ? "icon-spin" : undefined} />
                                  </Show>
                                  <span>
                                    {javaActionButtonLabel(
                                      installed(),
                                      path(),
                                      det()?.full_version,
                                      targetDistro(),
                                      busy()
                                    )}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  class="btn btn--sm btn--neutral java-icon-btn tip-right"
                                  onClick={() => runDetect(major)}
                                  disabled={busy() !== null}
                                  aria-label={`Detect Java ${major}`}
                                  data-tip={`Detect installed Java ${major}`}
                                >
                                  <IconSearch />
                                </button>
                                <button
                                  type="button"
                                  class="btn btn--sm btn--neutral java-icon-btn tip-right"
                                  onClick={() => runBrowse(major)}
                                  disabled={busy() !== null}
                                  aria-label={`Browse Java ${major}`}
                                  data-tip={`Browse for Java ${major} executable`}
                                >
                                  <IconFolderOpen />
                                </button>
                                <Show when={ownsCurrent()}>
                                  <button
                                    type="button"
                                    class="btn btn--sm btn--danger java-icon-btn tip-right"
                                    onClick={() => runDelete(major)}
                                    disabled={busy() !== null}
                                    aria-label={`Delete managed Java ${major}`}
                                    data-tip="Delete managed runtime"
                                  >
                                    <IconTrash />
                                  </button>
                                </Show>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                </section>
              </Show>
            </Show>

            {/* ═══════════════════════════════════════════════════════════════
                2. GAME DEFAULTS (Video / Controls & Assist / Audio / Per-Instance)
                ═══════════════════════════════════════════════════════════════ */}
            <Show when={isSearching() ? matchesGameTab() : tab() === "game"}>
              <Show when={!isSearching()}>
                <div class="settings-pane-header">
                  <div>
                    <div class="settings-pane-title">Game Defaults</div>
                    <div class="settings-pane-subtitle">Global options.txt preferences synced across instances</div>
                  </div>
                  <button
                    type="button"
                    class="btn btn--sm"
                    onClick={() => {
                      updateVideoSettings({
                        max_fps: 120,
                        vsync: true,
                        gui_scale: 0,
                        gamma: 1.0,
                        fov: 0.0,
                        view_bobbing: true,
                        fov_effects: 1.0,
                        show_subtitles: false,
                        mouse_sensitivity: 0.5,
                        invert_y_mouse: false,
                        auto_jump: false,
                        master_volume: 1.0,
                        music_volume: 1.0,
                        weather_volume: 1.0,
                        hostile_volume: 1.0,
                        block_volume: 1.0,
                        player_volume: 1.0,
                      });
                    }}
                  >
                    Reset Defaults
                  </button>
                </div>

                <div class="settings-sub-tabs" role="tablist" aria-label="Game defaults sections">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={gameSubTab() === "video"}
                    class={`settings-sub-tab ${gameSubTab() === "video" ? "active" : ""}`}
                    onClick={() => setGameSubTab("video")}
                  >
                    Video (5)
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={gameSubTab() === "controls"}
                    class={`settings-sub-tab ${gameSubTab() === "controls" ? "active" : ""}`}
                    onClick={() => setGameSubTab("controls")}
                  >
                    Controls &amp; Assist (6)
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={gameSubTab() === "audio"}
                    class={`settings-sub-tab ${gameSubTab() === "audio" ? "active" : ""}`}
                    onClick={() => setGameSubTab("audio")}
                  >
                    Audio Mixer (6)
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={gameSubTab() === "instances"}
                    class={`settings-sub-tab ${gameSubTab() === "instances" ? "active" : ""}`}
                    onClick={() => setGameSubTab("instances")}
                  >
                    Per-Instance ({(instances() || []).length})
                  </button>
                </div>
              </Show>

              {/* Video */}
              <Show when={isSearching() ? matchesVideo() : gameSubTab() === "video"}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Display &amp; Rendering</span>
                  </div>
                  <div class="settings-surface">
                    <Show when={isGameSection() || matches("max fps", "framerate", "fps limit")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Max FPS</span>
                          <span class="setting-desc">{(vs().max_fps ?? 120) === 260 ? "Unlimited" : `${vs().max_fps ?? 120} FPS`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range"
                            min="10"
                            max="260"
                            step="10"
                            value={vs().max_fps ?? 120}
                            class="slider vs-slider"
                            style={`--slider-pct:${((vs().max_fps ?? 120) - 10) / 250 * 100}%`}
                            onInput={(e) => {
                              const val = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${(val - 10) / 250 * 100}%`);
                              updateVideoSettings({ max_fps: val });
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("vsync", "vertical sync", "sync frame rate")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateVideoSettings({ vsync: !(vs().vsync ?? true) })}
                      >
                        <div class="setting-info">
                          <span class="setting-name">VSync</span>
                          <span class="setting-desc">Sync frame rate with monitor refresh</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={vs().vsync ?? true}
                            onChange={(val) => updateVideoSettings({ vsync: val })}
                            aria-label="VSync"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("gui scale", "ui scale", "interface scale")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">GUI Scale</span>
                          <span class="setting-desc">In-game user interface scale</span>
                        </div>
                        <div class="setting-control">
                          <Dropdown
                            value={String(vs().gui_scale ?? 0)}
                            options={[
                              { value: "0", label: "Auto" },
                              { value: "1", label: "Small" },
                              { value: "2", label: "Normal" },
                              { value: "3", label: "Large" },
                              { value: "4", label: "Huge" },
                            ]}
                            onChange={(val) => updateVideoSettings({ gui_scale: parseInt(val) })}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("brightness", "gamma", "light")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Brightness</span>
                          <span class="setting-desc">{Math.round((vs().gamma ?? 1) * 100) === 0 ? "Moody (0%)" : Math.round((vs().gamma ?? 1) * 100) === 100 ? "Bright (100%)" : `${Math.round((vs().gamma ?? 1) * 100)}%`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range"
                            min="0"
                            max="100"
                            step="1"
                            value={vs().gamma === null ? 100 : Math.round(vs().gamma! * 100)}
                            class="slider vs-slider"
                            style={`--slider-pct:${(vs().gamma === null ? 100 : Math.round(vs().gamma! * 100))}%`}
                            onInput={(e) => {
                              const pct = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${pct}%`);
                              updateVideoSettings({ gamma: pct / 100 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("fov", "field of view")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">FOV</span>
                          <span class="setting-desc">{`${Math.round(40 * (vs().fov ?? 0) + 70)}°`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range"
                            min="30"
                            max="110"
                            step="1"
                            value={vs().fov === null ? 70 : Math.round(40 * vs().fov! + 70)}
                            class="slider vs-slider"
                            style={`--slider-pct:${((vs().fov === null ? 70 : Math.round(40 * vs().fov! + 70)) - 30) / 80 * 100}%`}
                            onInput={(e) => {
                              const degrees = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${(degrees - 30) / 80 * 100}%`);
                              updateVideoSettings({ fov: (degrees - 70) / 40 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>
                  </div>
                </section>
              </Show>

              {/* Controls & Accessibility */}
              <Show when={isSearching() ? matchesControls() : gameSubTab() === "controls"}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Controls &amp; Mouse</span>
                  </div>
                  <div class="settings-surface">
                    <Show when={isGameSection() || matches("mouse sensitivity", "sensitivity", "aim", "mouse")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Mouse Sensitivity</span>
                          <span class="setting-desc">{Math.round((vs().mouse_sensitivity ?? 0.5) * 200) === 200 ? "Hyperspeed" : `${Math.round((vs().mouse_sensitivity ?? 0.5) * 200)}%`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range"
                            min="0"
                            max="200"
                            step="5"
                            value={vs().mouse_sensitivity === null ? 100 : Math.round(vs().mouse_sensitivity! * 200)}
                            class="slider vs-slider"
                            style={`--slider-pct:${(vs().mouse_sensitivity === null ? 100 : Math.round(vs().mouse_sensitivity! * 200)) / 2}%`}
                            onInput={(e) => {
                              const pct = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${pct / 2}%`);
                              updateVideoSettings({ mouse_sensitivity: pct / 200 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("invert mouse", "invert y", "axis")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateVideoSettings({ invert_y_mouse: !(vs().invert_y_mouse ?? false) })}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Invert Mouse</span>
                          <span class="setting-desc">Invert vertical looking axis</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={vs().invert_y_mouse ?? false}
                            onChange={(val) => updateVideoSettings({ invert_y_mouse: val })}
                            aria-label="Invert Mouse"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("auto-jump", "autojump", "jump")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateVideoSettings({ auto_jump: !(vs().auto_jump ?? false) })}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Auto-Jump</span>
                          <span class="setting-desc">Automatically jump up step blocks</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={vs().auto_jump ?? false}
                            onChange={(val) => updateVideoSettings({ auto_jump: val })}
                            aria-label="Auto-Jump"
                          />
                        </div>
                      </div>
                    </Show>
                  </div>
                </section>

                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Accessibility &amp; Motion</span>
                  </div>
                  <div class="settings-surface">
                    <Show when={isGameSection() || matches("view bobbing", "camera motion", "walking", "bobbing")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateVideoSettings({ view_bobbing: !(vs().view_bobbing ?? true) })}
                      >
                        <div class="setting-info">
                          <span class="setting-name">View Bobbing</span>
                          <span class="setting-desc">Camera motion while walking</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={vs().view_bobbing ?? true}
                            onChange={(val) => updateVideoSettings({ view_bobbing: val })}
                            aria-label="View Bobbing"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("fov effects", "distortion", "effects", "zoom")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">FOV Effects</span>
                          <span class="setting-desc">{`${Math.round((vs().fov_effects ?? 1) * 100)}%`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range"
                            min="0"
                            max="100"
                            step="1"
                            value={vs().fov_effects === null ? 100 : Math.round(vs().fov_effects! * 100)}
                            class="slider vs-slider"
                            style={`--slider-pct:${(vs().fov_effects === null ? 100 : Math.round(vs().fov_effects! * 100))}%`}
                            onInput={(e) => {
                              const pct = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${pct}%`);
                              updateVideoSettings({ fov_effects: pct / 100 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("subtitles", "show subtitles", "captions")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateVideoSettings({ show_subtitles: !(vs().show_subtitles ?? false) })}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Show Subtitles</span>
                          <span class="setting-desc">Directional sound captions on screen</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={vs().show_subtitles ?? false}
                            onChange={(val) => updateVideoSettings({ show_subtitles: val })}
                            aria-label="Show Subtitles"
                          />
                        </div>
                      </div>
                    </Show>
                  </div>
                </section>
              </Show>

              {/* Audio Mixer */}
              <Show when={isSearching() ? matchesAudio() : gameSubTab() === "audio"}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Sound Levels</span>
                  </div>
                  <div class="settings-surface">
                    <Show when={isGameSection() || matches("master volume", "master", "sound")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Master Volume</span>
                          <span class="setting-desc">{`${Math.round((vs().master_volume ?? 1) * 100)}%`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range" min="0" max="100" step="1"
                            value={vs().master_volume === null ? 100 : Math.round(vs().master_volume! * 100)}
                            class="slider vs-slider"
                            style={`--slider-pct:${(vs().master_volume === null ? 100 : Math.round(vs().master_volume! * 100))}%`}
                            onInput={(e) => {
                              const pct = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${pct}%`);
                              updateVideoSettings({ master_volume: pct / 100 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("music volume", "music", "soundtrack")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Music Volume</span>
                          <span class="setting-desc">{`${Math.round((vs().music_volume ?? 1) * 100)}%`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range" min="0" max="100" step="1"
                            value={vs().music_volume === null ? 100 : Math.round(vs().music_volume! * 100)}
                            class="slider vs-slider"
                            style={`--slider-pct:${(vs().music_volume === null ? 100 : Math.round(vs().music_volume! * 100))}%`}
                            onInput={(e) => {
                              const pct = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${pct}%`);
                              updateVideoSettings({ music_volume: pct / 100 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("weather volume", "weather", "rain", "thunder")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Weather</span>
                          <span class="setting-desc">{`${Math.round((vs().weather_volume ?? 1) * 100)}%`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range" min="0" max="100" step="1"
                            value={vs().weather_volume === null ? 100 : Math.round(vs().weather_volume! * 100)}
                            class="slider vs-slider"
                            style={`--slider-pct:${(vs().weather_volume === null ? 100 : Math.round(vs().weather_volume! * 100))}%`}
                            onInput={(e) => {
                              const pct = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${pct}%`);
                              updateVideoSettings({ weather_volume: pct / 100 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("hostile volume", "hostile", "monsters", "mobs")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Hostile Creatures</span>
                          <span class="setting-desc">{`${Math.round((vs().hostile_volume ?? 1) * 100)}%`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range" min="0" max="100" step="1"
                            value={vs().hostile_volume === null ? 100 : Math.round(vs().hostile_volume! * 100)}
                            class="slider vs-slider"
                            style={`--slider-pct:${(vs().hostile_volume === null ? 100 : Math.round(vs().hostile_volume! * 100))}%`}
                            onInput={(e) => {
                              const pct = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${pct}%`);
                              updateVideoSettings({ hostile_volume: pct / 100 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("block volume", "blocks", "placing", "breaking")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Blocks</span>
                          <span class="setting-desc">{`${Math.round((vs().block_volume ?? 1) * 100)}%`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range" min="0" max="100" step="1"
                            value={vs().block_volume === null ? 100 : Math.round(vs().block_volume! * 100)}
                            class="slider vs-slider"
                            style={`--slider-pct:${(vs().block_volume === null ? 100 : Math.round(vs().block_volume! * 100))}%`}
                            onInput={(e) => {
                              const pct = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${pct}%`);
                              updateVideoSettings({ block_volume: pct / 100 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isGameSection() || matches("player volume", "players", "footsteps")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Players</span>
                          <span class="setting-desc">{`${Math.round((vs().player_volume ?? 1) * 100)}%`}</span>
                        </div>
                        <div class="setting-control">
                          <input
                            type="range" min="0" max="100" step="1"
                            value={vs().player_volume === null ? 100 : Math.round(vs().player_volume! * 100)}
                            class="slider vs-slider"
                            style={`--slider-pct:${(vs().player_volume === null ? 100 : Math.round(vs().player_volume! * 100))}%`}
                            onInput={(e) => {
                              const pct = parseInt(e.currentTarget.value);
                              e.currentTarget.style.setProperty('--slider-pct', `${pct}%`);
                              updateVideoSettings({ player_volume: pct / 100 });
                            }}
                          />
                        </div>
                      </div>
                    </Show>
                  </div>
                </section>
              </Show>

              {/* Per-Instance Overrides */}
              <Show when={isSearching() ? matchesInstanceOverrides() : gameSubTab() === "instances"}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Configure Individual Instances</span>
                    <span class="settings-group-hint">Jump to per-instance Java, RAM, or mod overrides</span>
                  </div>
                  <div class="settings-surface settings-surface-pad">
                    <div class="card-grid">
                      <For each={instances() || []}>
                        {(inst) => {
                          const iconUrl = resolveAssetUrl(inst.icon);
                          const colorClass = (() => {
                            switch (inst.loader.type) {
                              case "fabric": return "fabric";
                              case "quilt": return "quilt";
                              case "neoforge": return "blue";
                              case "forge": return "orange";
                              default: return "green";
                            }
                          })();
                          return (
                            <Show when={!isSearching() || isGameSection() || matches(inst.name, inst.game_version, inst.loader.type)}>
                              <div class="card card--inst" style="cursor:pointer" onClick={() => openInstanceOptions(inst.id)}>
                                <div class={`inst-card-thumb inst-card-icon ${colorClass}`}>
                                  <Show when={iconUrl} fallback={
                                    <span class="inst-card-thumb-letter">{inst.name.trim().charAt(0).toUpperCase() || "?"}</span>
                                  }>
                                    <img
                                      src={iconUrl!}
                                      alt=""
                                      draggable={false}
                                      onError={(e) => { e.currentTarget.style.display = "none"; }}
                                    />
                                  </Show>
                                </div>
                                <div class="inst-card-body">
                                  <div class="inst-card-title">{inst.name}</div>
                                  <div class="inst-card-sub">
                                    {inst.game_version} · {inst.mod_count} {inst.mod_count === 1 ? "mod" : "mods"} · {inst.window.width}x{inst.window.height}
                                  </div>
                                  <div class="inst-card-badges">
                                    <div class="inst-card-badges-track">
                                      <span class={`badge badge--loader ${loaderBadgeClass(inst.loader.type)}`}>{loaderLabel(inst.loader.type)}</span>
                                      <Show when={(inst.source_platforms || []).length > 0}>
                                        <Show
                                          when={inst.source_platforms[0] === "curseforge"}
                                          fallback={
                                            <span class="badge badge--source badge--modrinth tip-below" data-tip="Modrinth"><IconModrinth /></span>
                                          }
                                        >
                                          <span class="badge badge--source badge--curseforge tip-below" data-tip="CurseForge"><IconCurseForge /></span>
                                        </Show>
                                      </Show>
                                      <Show when={inst.ingame_cape_supported}>
                                        <span class="badge badge--companion tip-below" data-tip="Companion mod">
                                          <img src="/logo.png" alt="Vermeil" draggable={false} />
                                        </span>
                                      </Show>
                                    </div>
                                  </div>
                                </div>
                                <div class="inst-card-arrow">
                                  <IconChevronRight />
                                </div>
                              </div>
                            </Show>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                </section>
              </Show>
            </Show>

            {/* ═══════════════════════════════════════════════════════════════
                3. STORAGE & NETWORK (Disk Paths, Concurrency, Platform APIs)
                ═══════════════════════════════════════════════════════════════ */}
            <Show when={isSearching() ? matchesStorageTab() : tab() === "storage"}>
              <Show when={!isSearching()}>
                <div class="settings-pane-header">
                  <div>
                    <div class="settings-pane-title">Storage &amp; Network</div>
                    <div class="settings-pane-subtitle">Local directories, cache cleanup, download concurrency, and API keys</div>
                  </div>
                </div>
              </Show>

              <Show when={!isSearching() || matchesStorage()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Local Storage</span>
                  </div>
                  <div class="settings-surface">
                    <div class="settings-list-row clickable" onClick={() => openAppDirectory()}>
                      <div class="setting-info">
                        <span class="setting-name">App directory</span>
                        <span class="setting-desc settings-val--mono">{appDirectory() ?? "…"}</span>
                      </div>
                      <div class="setting-control">
                        <button
                          class="btn btn--sm"
                          onClick={(e) => { e.stopPropagation(); openAppDirectory(); }}
                        >
                          <IconFolderOpen /> Open
                        </button>
                      </div>
                    </div>

                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">App cache</span>
                        <span class="setting-desc">{formatCacheSize()} MB cached metadata and installers</span>
                      </div>
                      <div class="setting-control">
                        <button class="btn btn--sm" onClick={handlePurgeCache} disabled={purging()}>
                          {purging() ? "Purging..." : "Purge cache"}
                        </button>
                      </div>
                    </div>

                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">Shared game data</span>
                        <span class="setting-desc">{formatSharedDataSize()} shared Minecraft assets and libraries</span>
                      </div>
                      <div class="setting-control">
                        <button
                          class="btn btn--sm"
                          onClick={handlePurgeSharedData}
                          disabled={purgingShared() || sharedDataSize() === 0}
                        >
                          {purgingShared() ? "Cleaning..." : "Clean data"}
                        </button>
                      </div>
                    </div>
                  </div>
                </section>
              </Show>

              <Show when={!isSearching() || matchesPerformance()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Concurrency &amp; Bandwidth</span>
                  </div>
                  <div class="settings-surface">
                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">Concurrent downloads</span>
                        <span class="setting-desc">Max files downloading simultaneously (1–20)</span>
                      </div>
                      <div class="setting-control">
                        <div class="concurrency-control">
                          <input
                            class="concurrency-slider"
                            type="range" min="1" max="20" step="1"
                            value={dlValue()}
                            style={`--slider-pct: ${((dlValue() - 1) / 19) * 100}%`}
                            onInput={(e) => {
                              const safe = clampConcurrency(parseInt(e.currentTarget.value), 20);
                              e.currentTarget.style.setProperty('--slider-pct', `${((safe - 1) / 19) * 100}%`);
                              setDlDraft(safe);
                              updateSetting("concurrent_downloads", safe);
                            }}
                          />
                          <input
                            class="concurrency-number"
                            type="number" min="1" max="20"
                            value={dlValue()}
                            onChange={(e) => {
                              const safe = clampConcurrency(parseInt(e.currentTarget.value), 20);
                              e.currentTarget.value = String(safe);
                              setDlDraft(safe);
                              updateSetting("concurrent_downloads", safe);
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">Concurrent writes</span>
                        <span class="setting-desc">Max files written to disk simultaneously (1–50)</span>
                      </div>
                      <div class="setting-control">
                        <div class="concurrency-control">
                          <input
                            class="concurrency-slider"
                            type="range" min="1" max="50" step="1"
                            value={wrValue()}
                            style={`--slider-pct: ${((wrValue() - 1) / 49) * 100}%`}
                            onInput={(e) => {
                              const safe = clampConcurrency(parseInt(e.currentTarget.value), 50);
                              e.currentTarget.style.setProperty('--slider-pct', `${((safe - 1) / 49) * 100}%`);
                              setWrDraft(safe);
                              updateSetting("concurrent_writes", safe);
                            }}
                          />
                          <input
                            class="concurrency-number"
                            type="number" min="1" max="50"
                            value={wrValue()}
                            onChange={(e) => {
                              const safe = clampConcurrency(parseInt(e.currentTarget.value), 50);
                              e.currentTarget.value = String(safe);
                              setWrDraft(safe);
                              updateSetting("concurrent_writes", safe);
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">Download speed limit</span>
                        <span class="setting-desc">
                          {speedValue() === 0 ? "Unlimited bandwidth (0 = uncapped)" : `Capped at ${speedValue()} MB/s across all transfers`}
                        </span>
                      </div>
                      <div class="setting-control">
                        <div class="concurrency-control">
                          <input
                            class="concurrency-slider"
                            type="range" min="0" max="100" step="1"
                            value={Math.min(speedValue(), 100)}
                            style={`--slider-pct: ${(Math.min(speedValue(), 100) / 100) * 100}%`}
                            onInput={(e) => {
                              const safe = clampSpeedLimit(parseInt(e.currentTarget.value));
                              e.currentTarget.style.setProperty('--slider-pct', `${(Math.min(safe, 100) / 100) * 100}%`);
                              setSpeedDraft(safe);
                              updateSetting("download_speed_limit_mb", safe);
                            }}
                          />
                          <input
                            class="concurrency-number"
                            type="number" min="0" max="500"
                            value={speedValue()}
                            onChange={(e) => {
                              const safe = clampSpeedLimit(parseInt(e.currentTarget.value));
                              e.currentTarget.value = String(safe);
                              setSpeedDraft(safe);
                              updateSetting("download_speed_limit_mb", safe);
                            }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </section>
              </Show>

              <Show when={!isSearching() || matchesApis()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Content Platform APIs</span>
                    <span class="settings-group-hint">Optional BYOK credentials</span>
                  </div>
                  <div class="settings-surface settings-surface-pad">
                    <div class="api-credential-grid">
                      {/* CurseForge API Key Card */}
                      <div class="api-credential-card api-credential-card--curseforge">
                        <div class="api-credential-header">
                          <div class="api-credential-title-wrap">
                            <IconCurseForge />
                            <span class="api-credential-title">CurseForge API Key</span>
                          </div>
                          <Show when={Boolean(settings()?.curseforge_api_key?.trim())} fallback={
                            <span class="api-status-badge api-status-badge--default">Default</span>
                          }>
                            <span class="api-status-badge api-status-badge--custom">Custom</span>
                          </Show>
                        </div>
                        <span class="api-credential-desc">
                          Used for browsing, downloading mods, and importing modpacks. Leave blank to use the built-in default key.
                        </span>
                        <div class="api-credential-input-group">
                          <div class="api-credential-input-wrap">
                            <input
                              type={isCfFeedback() ? "text" : (showCfKey() ? "text" : "password")}
                              class={cfInputClass()}
                              placeholder={settings()?.curseforge_api_key ? "Custom key active" : "Using built-in default key"}
                              value={cfInputValue()}
                              readOnly={isCfFeedback()}
                              spellcheck={false}
                              onInput={(e) => {
                                if (!isCfFeedback()) setCfKeyDraft(e.currentTarget.value);
                              }}
                              onFocus={clearCfFeedback}
                              onClick={clearCfFeedback}
                              onBlur={commitCfKey}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  commitCfKey();
                                  (e.currentTarget as HTMLInputElement).blur();
                                } else if (e.key === "Escape") {
                                  setCfKeyDraft(null);
                                  (e.currentTarget as HTMLInputElement).blur();
                                }
                              }}
                            />
                            <button
                              type="button"
                              class="api-credential-eye-btn tip-below tip-right"
                              data-tip={showCfKey() ? "Hide key" : "Show key"}
                              aria-label={showCfKey() ? "Hide key" : "Show key"}
                              disabled={isCfFeedback()}
                              onClick={() => setShowCfKey(!showCfKey())}
                            >
                              <Show when={showCfKey()} fallback={<IconEye />}>
                                <IconEyeOff />
                              </Show>
                            </button>
                          </div>
                          <button
                            type="button"
                            class="btn btn--sm btn--neutral"
                            disabled={testingCf()}
                            onClick={handleTestCf}
                          >
                            {testingCf() ? "Testing..." : "Test"}
                          </button>
                          <Show when={Boolean(settings()?.curseforge_api_key?.trim())}>
                            <button
                              type="button"
                              class="btn btn--sm btn--neutral"
                              onClick={handleResetCf}
                            >
                              Reset
                            </button>
                          </Show>
                        </div>
                      </div>

                      {/* Modrinth Access Token Card */}
                      <div class="api-credential-card api-credential-card--modrinth">
                        <div class="api-credential-header">
                          <div class="api-credential-title-wrap">
                            <IconModrinth />
                            <span class="api-credential-title">Modrinth Access Token</span>
                          </div>
                          <Show when={Boolean(settings()?.modrinth_token?.trim())} fallback={
                            <span class="api-status-badge api-status-badge--default">Public</span>
                          }>
                            <span class="api-status-badge api-status-badge--custom">Personal PAT</span>
                          </Show>
                        </div>
                        <span class="api-credential-desc">
                          Personal access token (PAT) for authenticated requests and higher rate limits. Optional (public by default).
                        </span>
                        <div class="api-credential-input-group">
                          <div class="api-credential-input-wrap">
                            <input
                              type={isModrinthFeedback() ? "text" : (showModrinthToken() ? "text" : "password")}
                              class={modrinthInputClass()}
                              placeholder={settings()?.modrinth_token ? "Personal PAT active" : "Leave blank for public access"}
                              value={modrinthInputValue()}
                              readOnly={isModrinthFeedback()}
                              spellcheck={false}
                              onInput={(e) => {
                                if (!isModrinthFeedback()) setModrinthTokenDraft(e.currentTarget.value);
                              }}
                              onFocus={clearModrinthFeedback}
                              onClick={clearModrinthFeedback}
                              onBlur={commitModrinthToken}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  commitModrinthToken();
                                  (e.currentTarget as HTMLInputElement).blur();
                                } else if (e.key === "Escape") {
                                  setModrinthTokenDraft(null);
                                  (e.currentTarget as HTMLInputElement).blur();
                                }
                              }}
                            />
                            <button
                              type="button"
                              class="api-credential-eye-btn tip-below tip-right"
                              data-tip={showModrinthToken() ? "Hide token" : "Show token"}
                              aria-label={showModrinthToken() ? "Hide token" : "Show token"}
                              disabled={isModrinthFeedback()}
                              onClick={() => setShowModrinthToken(!showModrinthToken())}
                            >
                              <Show when={showModrinthToken()} fallback={<IconEye />}>
                                <IconEyeOff />
                              </Show>
                            </button>
                          </div>
                          <button
                            type="button"
                            class="btn btn--sm btn--neutral"
                            disabled={testingModrinth()}
                            onClick={handleTestModrinth}
                          >
                            {testingModrinth() ? "Testing..." : "Test"}
                          </button>
                          <Show when={Boolean(settings()?.modrinth_token?.trim())}>
                            <button
                              type="button"
                              class="btn btn--sm btn--neutral"
                              onClick={handleClearModrinth}
                            >
                              Clear
                            </button>
                          </Show>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>
              </Show>
            </Show>

            {/* ═══════════════════════════════════════════════════════════════
                4. APPEARANCE (Themes, Launcher Window Size, Dock, Notifications)
                ═══════════════════════════════════════════════════════════════ */}
            <Show when={isSearching() ? matchesAppearanceTab() : tab() === "appearance"}>
              <Show when={!isSearching()}>
                <div class="settings-pane-header">
                  <div>
                    <div class="settings-pane-title">Appearance</div>
                    <div class="settings-pane-subtitle">Color themes, launcher window dimensions, floating dock, and startup polish</div>
                  </div>
                </div>
              </Show>

              <Show when={!isSearching() || matchesThemes()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Theme Palette</span>
                    <span class="settings-group-hint">Synced with desktop shortcuts &amp; Companion</span>
                  </div>
                  <div class="settings-theme-strip">
                    <For each={THEMES}>
                      {(t) => {
                        const isActive = () => (settings()?.theme || "neon-aurora") === t.id;
                        return (
                          <div
                            class={`settings-theme-tile ${isActive() ? "active" : ""}`}
                            onClick={() => updateSetting("theme", t.id)}
                          >
                            <div class="settings-theme-tile-emblem">
                              <img src={t.logo} alt={t.name} draggable={false} />
                            </div>
                            <div class="settings-theme-tile-name">{t.name}</div>
                            <div class="settings-theme-tile-swatches">
                              <For each={t.swatches}>
                                {(hex) => (
                                  <span
                                    class="theme-swatch tip-below"
                                    data-tip={hex}
                                    style={{ "background-color": hex }}
                                  />
                                )}
                              </For>
                            </div>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </section>
              </Show>

              <Show when={!isSearching() || matchesInterface()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Launcher Interface</span>
                  </div>
                  <div class="settings-surface">
                    <Show when={isAppearanceSection() || matches("window size preset", "launcher window", "window size", "preset", "dimensions")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Launcher window size</span>
                          <span class="setting-desc">Dimensions and initial scale for the launcher window</span>
                        </div>
                        <div class="setting-control">
                          <Dropdown
                            width="185px"
                            value={settings()!.window_size_preset || "1100x720"}
                            options={[
                              { value: "1100x720", label: "Compact (1100 × 720)" },
                              { value: "1280x800", label: "Standard (1280 × 800)" },
                              { value: "1440x900", label: "Large (1440 × 900)" },
                              { value: "1600x1000", label: "Expanded (1600 × 1000)" },
                            ]}
                            onChange={(val) => updateSetting("window_size_preset", val)}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isAppearanceSection() || matches("Auto-hide dock", "Hide floating dock across all screens until hovered", "dock", "autohide", "floating dock")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateSetting("auto_hide_dock", !settings()!.auto_hide_dock)}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Auto-hide floating dock</span>
                          <span class="setting-desc">Hides floating dock across all screens until hovered</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={settings()!.auto_hide_dock}
                            onChange={(val) => updateSetting("auto_hide_dock", val)}
                            aria-label="Auto-hide floating dock"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isAppearanceSection() || matches("Pagination dock position", "Position and orientation of the pagination dock", "pagination", "page dock")}>
                      <div class="settings-list-row">
                        <div class="setting-info">
                          <span class="setting-name">Pagination dock position</span>
                          <span class="setting-desc">Position and orientation of the page indicator</span>
                        </div>
                        <div class="setting-control">
                          <Dropdown
                            width="150px"
                            value={settings()!.pagination_position || "bottom"}
                            options={[
                              { value: "bottom", label: "Bottom Centered" },
                              { value: "left", label: "Left Centered" },
                              { value: "right", label: "Right Centered" },
                            ]}
                            onChange={(val) => updateSetting("pagination_position", val as "bottom" | "left" | "right")}
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isAppearanceSection() || matches("Boot splash", "Show the animated logo splash on startup", "splash", "startup", "boot")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateSetting("splash_screen", !settings()!.splash_screen)}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Boot splash animation</span>
                          <span class="setting-desc">Show animated logo splash on launcher startup</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={settings()!.splash_screen}
                            onChange={(val) => updateSetting("splash_screen", val)}
                            aria-label="Boot splash animation"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isAppearanceSection() || matches("Download notifications", "Show toast notifications when downloads start and complete", "toasts", "download toast", "notifications")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateSetting("download_toasts", !settings()!.download_toasts)}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Download notifications</span>
                          <span class="setting-desc">Show toast notifications for downloads</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={settings()!.download_toasts}
                            onChange={(val) => updateSetting("download_toasts", val)}
                            aria-label="Download notifications"
                          />
                        </div>
                      </div>
                    </Show>
                  </div>
                </section>
              </Show>
            </Show>

            {/* ═══════════════════════════════════════════════════════════════
                5. BEHAVIOR & SYNC (Companion, Discord, Tray, Logs, Safety)
                ═══════════════════════════════════════════════════════════════ */}
            <Show when={isSearching() ? matchesBehaviorTab() : tab() === "behavior"}>
              <Show when={!isSearching()}>
                <div class="settings-pane-header">
                  <div>
                    <div class="settings-pane-title">Behavior &amp; Sync</div>
                    <div class="settings-pane-subtitle">Companion mod integration, Discord presence, and process lifecycle</div>
                  </div>
                </div>
              </Show>

              <Show when={!isSearching() || matchesIntegrations()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Integrations</span>
                  </div>
                  <div class="settings-surface">
                    <Show when={isBehaviorSection() || matches("Vermeil companion mod", "Auto-install companion mod", "companion", "in-game cape", "companion mod")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateSetting("enable_companion_mod", !(settings()!.enable_companion_mod ?? true))}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Global companion auto-install</span>
                          <span class="setting-desc">Installs Vermeil Companion automatically during instance preparation</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={settings()!.enable_companion_mod ?? true}
                            onChange={(val) => updateSetting("enable_companion_mod", val)}
                            aria-label="Global companion auto-install"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isBehaviorSection() || matches("Discord Rich Presence", "Display playing status", "discord", "rpc", "rich presence")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateSetting("discord_rpc", !settings()!.discord_rpc)}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Discord Rich Presence</span>
                          <span class="setting-desc">Show active instance and game status in Discord</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={settings()!.discord_rpc}
                            onChange={(val) => updateSetting("discord_rpc", val)}
                            aria-label="Discord Rich Presence"
                          />
                        </div>
                      </div>
                    </Show>
                  </div>
                </section>
              </Show>

              <Show when={!isSearching() || matchesLifecycle()}>
                <section class="settings-group">
                  <div class="settings-group-header">
                    <span class="settings-group-title">Launch Lifecycle &amp; Safety</span>
                  </div>
                  <div class="settings-surface">
                    <Show when={isBehaviorSection() || matches("Minimize to tray on launch", "Hides launcher when game starts", "tray", "minimize", "hide", "close")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateSetting("close_on_launch", !settings()!.close_on_launch)}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Minimize to tray on launch</span>
                          <span class="setting-desc">Hides the launcher window when Minecraft starts</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={settings()!.close_on_launch}
                            onChange={(val) => updateSetting("close_on_launch", val)}
                            aria-label="Minimize to tray on launch"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isBehaviorSection() || matches("Pop out logs on launch", "Opens the game log in a separate window", "logs", "popout", "console")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateSetting("popout_logs", !settings()!.popout_logs)}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Pop out logs on launch</span>
                          <span class="setting-desc">Opens the live game console in a separate window</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={settings()!.popout_logs}
                            onChange={(val) => updateSetting("popout_logs", val)}
                            aria-label="Pop out logs on launch"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isBehaviorSection() || matches("Show snapshots", "Include experimental versions", "snapshots", "snapshot", "experimental")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateSetting("show_snapshots", !settings()!.show_snapshots)}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Show Minecraft snapshots</span>
                          <span class="setting-desc">Include experimental Minecraft snapshots when creating instances</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={settings()!.show_snapshots}
                            onChange={(val) => updateSetting("show_snapshots", val)}
                            aria-label="Show Minecraft snapshots"
                          />
                        </div>
                      </div>
                    </Show>

                    <Show when={isBehaviorSection() || matches("Force delete", "Skip confirmation when deleting instances", "delete", "remove", "confirmation")}>
                      <div
                        class="settings-list-row clickable"
                        onClick={() => updateSetting("force_delete", !settings()!.force_delete)}
                      >
                        <div class="setting-info">
                          <span class="setting-name">Force direct delete</span>
                          <span class="setting-desc">Skip confirmation dialog when removing instances</span>
                        </div>
                        <div class="setting-control">
                          <TactileSwitch
                            checked={settings()!.force_delete}
                            onChange={(val) => updateSetting("force_delete", val)}
                            aria-label="Force direct delete"
                          />
                        </div>
                      </div>
                    </Show>
                  </div>
                </section>
              </Show>
            </Show>

            {/* ═══════════════════════════════════════════════════════════════
                6. KEYBINDS
                ═══════════════════════════════════════════════════════════════ */}
            <Show when={isSearching() ? matchesKeybinds() : tab() === "keybinds"}>
              <Show when={!isSearching()}>
                <div class="settings-pane-header">
                  <div>
                    <div class="settings-pane-title">Keybinds</div>
                    <div class="settings-pane-subtitle">Global keyboard shortcuts and in-app navigation hotkeys</div>
                  </div>
                  <button type="button" class="btn btn--sm" onClick={() => updateSetting("keybinds", {})}>
                    Reset to Defaults
                  </button>
                </div>
              </Show>

              <section class="settings-group">
                <div class="settings-group-header">
                  <span class="settings-group-title">Global Launcher Hotkeys</span>
                  <span class="settings-group-hint">Click a binding &amp; press new keys · Escape cancels</span>
                </div>
                <div class="settings-keybinds-grid">
                  <For each={KEYBINDS}>
                    {(action) => (
                      <Show when={isKeybindsSection() || matches(action.label, action.description, action.default)}>
                        <div class="settings-list-row">
                          <div class="setting-info">
                            <span class="setting-name">{action.label}</span>
                            <Show when={action.description}>
                              <span class="setting-desc">{action.description}</span>
                            </Show>
                          </div>
                          <div class="setting-control">
                            <KeybindCapture
                              binding={resolveBinding(action.id, settings()?.keybinds)}
                              defaultBinding={action.default}
                              onChange={(newBinding) => {
                                const current = { ...(settings()?.keybinds ?? {}) };
                                if (!newBinding) {
                                  delete current[action.id];
                                } else {
                                  current[action.id] = newBinding;
                                }
                                updateSetting("keybinds", current);
                              }}
                            />
                          </div>
                        </div>
                      </Show>
                    )}
                  </For>
                </div>
              </section>
            </Show>

            {/* ═══════════════════════════════════════════════════════════════
                7. ABOUT & UPDATES
                ═══════════════════════════════════════════════════════════════ */}
            <Show when={isSearching() ? matchesAbout() : tab() === "about"}>
              <Show when={!isSearching()}>
                <div class="settings-pane-header">
                  <div>
                    <div class="settings-pane-title">About &amp; Updates</div>
                    <div class="settings-pane-subtitle">Version info, release channels, privacy, and open-source links</div>
                  </div>
                </div>
              </Show>

              <section class="settings-group">
                <div class="settings-group-header">
                  <span class="settings-group-title">Software &amp; Release Channel</span>
                </div>
                <div class="settings-surface">
                  <Show when={isAboutSection() || matches("Vermeil", "Version", appVersion())}>
                    <div class="settings-list-row">
                      <div class="setting-info">
                        <div style="display: flex; align-items: center; gap: 8px;">
                          <span class="setting-name">Vermeil Launcher</span>
                          <span
                            class="card-section-tag"
                            style={`font-size: 10px; font-weight: 700; padding: 2px 6px; letter-spacing: 0.5px; background: ${isCurrentExperimental() ? "rgba(234, 179, 8, 0.15)" : "rgba(16, 185, 129, 0.15)"}; color: ${isCurrentExperimental() ? "#eab308" : "#10b981"}; border: 1px solid ${isCurrentExperimental() ? "rgba(234, 179, 8, 0.3)" : "rgba(16, 185, 129, 0.3)"};`}
                          >
                            {isCurrentExperimental() ? "EXPERIMENTAL" : "STABLE"}
                          </span>
                        </div>
                        <span class="setting-desc">Version {appVersion() || "..."} (Tauri v2 · SolidJS)</span>
                      </div>
                      <div class="setting-control">
                        <button
                          class="btn btn--sm btn--primary"
                          disabled={checkingUpdate()}
                          onClick={handleManualUpdateCheck}
                        >
                          {checkingUpdate() ? "Checking..." : "Check for updates"}
                        </button>
                      </div>
                    </div>
                  </Show>

                  <Show when={isAboutSection() || matches("Release Channel", "Update channel", "channel", "stable", "experimental")}>
                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">Release channel</span>
                        <span class="setting-desc">
                          {activeChannel() === "experimental"
                            ? "Opted in to bleeding-edge test builds"
                            : "Standard verified production releases"}
                        </span>
                      </div>
                      <div class="setting-control">
                        <div class="update-channel-pills">
                          <button
                            type="button"
                            class={`update-channel-pill ${activeChannel() === "stable" ? "active" : ""}`}
                            onClick={() => handleChannelSwitch("stable")}
                          >
                            Stable
                          </button>
                          <button
                            type="button"
                            class={`update-channel-pill ${activeChannel() === "experimental" ? "active" : ""}`}
                            onClick={() => handleChannelSwitch("experimental")}
                          >
                            Experimental
                          </button>
                        </div>
                      </div>
                    </div>
                  </Show>

                  <Show when={isAboutSection() || matches("Auto-update launcher", "Automatically checks for updates", "update", "updates", "updater")}>
                    <div
                      class="settings-list-row clickable"
                      onClick={() => updateSetting("auto_update", !settings()!.auto_update)}
                    >
                      <div class="setting-info">
                        <span class="setting-name">Auto-update launcher</span>
                        <span class="setting-desc">Silently check for new versions on startup</span>
                      </div>
                      <div class="setting-control">
                        <TactileSwitch
                          checked={settings()!.auto_update}
                          onChange={(val) => updateSetting("auto_update", val)}
                          aria-label="Auto-update launcher"
                        />
                      </div>
                    </div>
                  </Show>
                </div>
              </section>

              <section class="settings-group">
                <div class="settings-group-header">
                  <span class="settings-group-title">Project &amp; Legal</span>
                </div>
                <div class="settings-surface">
                  <Show when={isAboutSection() || matches("Website", "vermeillauncher.app")}>
                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">Official Website</span>
                        <span class="setting-desc">vermeillauncher.app</span>
                      </div>
                      <div class="setting-control">
                        <button class="btn btn--sm" onClick={() => openUrl("https://vermeillauncher.app/")}>
                          <IconGlobe /> Visit
                        </button>
                      </div>
                    </div>
                  </Show>

                  <Show when={isAboutSection() || matches("GitHub", "Repository", "Source code")}>
                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">GitHub Repository</span>
                        <span class="setting-desc">Source code, issues, and discussions</span>
                      </div>
                      <div class="setting-control">
                        <button class="btn btn--sm" onClick={() => openUrl("https://github.com/VermeilDev/Vermeil-Launcher")}>
                          Open GitHub
                        </button>
                      </div>
                    </div>
                  </Show>

                  <Show when={isAboutSection() || matches("Privacy", "No data is collected", "telemetry")}>
                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">Privacy Policy</span>
                        <span class="setting-desc">Zero telemetry, local device storage only</span>
                      </div>
                      <div class="setting-control">
                        <button class="btn btn--sm" onClick={() => openUrl("https://github.com/VermeilDev/Vermeil-Launcher/blob/main/PRIVACY.md")}>
                          Read policy
                        </button>
                      </div>
                    </div>
                  </Show>

                  <Show when={isAboutSection() || matches("License", "GPLv3", "Open source")}>
                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">Open Source License</span>
                        <span class="setting-desc">GNU General Public License v3.0 (or later)</span>
                      </div>
                      <div class="setting-control">
                        <button class="btn btn--sm" onClick={() => openUrl("https://github.com/VermeilDev/Vermeil-Launcher/blob/main/LICENSE")}>
                          View license
                        </button>
                      </div>
                    </div>
                  </Show>

                  <Show when={isAboutSection() || matches("Disclaimer", "unofficial Minecraft launcher")}>
                    <div class="settings-list-row">
                      <div class="setting-info">
                        <span class="setting-name">Disclaimer</span>
                        <span class="setting-desc">Unofficial launcher. Not affiliated with or endorsed by Mojang or Microsoft.</span>
                      </div>
                      <div class="setting-control">
                        <span class="bento-badge">GPLv3</span>
                      </div>
                    </div>
                  </Show>
                </div>
              </section>
            </Show>

            {/* Empty state when search has no results */}
            <Show when={!hasAnyMatches()}>
              <div class="settings-no-results">
                No settings found matching "{search()}"
              </div>
            </Show>
          </Show>
        </div>{/* .settings-pane */}
      </div>{/* .settings-rail-shell */}

      {/* Chooser modal — rendered at the screen root so it overlays the
          Settings tabs when the Detect action returns multiple matches. The
          single-match path bypasses this entirely (auto-applied in
          `runDetect`). */}
      <Show when={chooser()}>
        <JavaChooserModal
          major={chooser()!.major}
          options={chooser()!.options}
          onCancel={() => setChooser(null)}
          onPick={async (install) => {
            const major = chooser()!.major;
            setChooser(null);
            await applyDetection(major, install);
          }}
        />
      </Show>

      {/* Floating Unsaved Changes Save/Discard Bar */}
      <Show when={hasUnsavedChanges()}>
        <div class={`settings-save-bar ${isDockHidden() ? "dock-hidden" : ""}`}>
          <div class="settings-save-bar-info">
            <span class="settings-save-bar-dot" />
            <span>You have unsaved changes</span>
          </div>
          <div class="settings-save-bar-actions">
            <button
              type="button"
              class="btn btn--sm"
              disabled={savingChanges()}
              onClick={handleDiscardChanges}
            >
              Discard
            </button>
            <button
              type="button"
              class="btn btn--primary btn--sm"
              disabled={savingChanges()}
              onClick={handleSaveChanges}
            >
              {savingChanges() ? "Saving..." : "Save Changes"}
            </button>
          </div>
        </div>
      </Show>

      {/* Rollback confirmation modal */}
      <Show when={showRollbackConfirmModal()}>
        <div class="modal-overlay" onClick={() => setShowRollbackConfirmModal(false)}>
          <div
            class="modal"
            style="width: 480px; max-width: 95vw;"
            onClick={(e) => e.stopPropagation()}
          >
            <div class="modal-header">
              <div class="modal-header-left">
                <span class="card-section-tag tag-settings-general">CHANNEL ROLLBACK</span>
                <div>
                  <div class="modal-title">Switch to Stable Channel?</div>
                  <div style="font-size: 11px; color: var(--muted); margin-top: 2px">
                    Current build: v{appVersion()} (Experimental)
                  </div>
                </div>
              </div>
            </div>

            <div class="modal-body" style="display: flex; flex-direction: column; gap: var(--space-3); font-size: 13px; line-height: 1.5; color: var(--text-muted);">
              <p>
                You are currently running an experimental pre-release. Switching to the <strong>Stable</strong> channel will check for the latest verified production milestone and offer a safe rollback.
              </p>
              <div style="background: var(--surface-sunken); border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border)); border-radius: var(--radius-sm); padding: 12px 14px; font-size: 12px; color: var(--text); line-height: 1.5;">
                <strong style="color: var(--accent);">Data Safety:</strong> All your Minecraft instances, worlds, saves, screenshots, shaderpacks, and accounts will be completely preserved.
              </div>
            </div>

            <div class="modal-footer">
              <button
                class="btn btn--subtle"
                onClick={() => setShowRollbackConfirmModal(false)}
              >
                Cancel
              </button>
              <button
                class="btn btn--primary"
                onClick={confirmRollbackToStable}
              >
                Rollback to Stable
              </button>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
};

export default Settings;
