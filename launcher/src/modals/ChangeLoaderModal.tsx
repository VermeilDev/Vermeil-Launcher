// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createResource, createEffect, createMemo, Show, For, onCleanup, onMount } from "solid-js";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import {
  instances,
  refetchInstances,
  showToast,
  gameRunning,
  trackDownload,
  completeDownload,
  setActiveScreen,
  setActiveInstanceId,
  setInitialInstanceTab,
} from "../App";
import {
  getFabricLoaderVersions,
  getFabricGameVersions,
  getQuiltLoaderVersions,
  getQuiltGameVersions,
  getNeoforgeVersions,
  getNeoforgeGameVersions,
  getForgeVersions,
  getForgeGameVersions,
  changeInstanceLoader,
  syncInstanceMods,
  FabricVersion,
  ModConversionProgress,
} from "../ipc/commands";
import { loaderLabel } from "../lib/loader";
import {
  IconCube,
  IconLayers,
  IconBolt,
  IconAnvil,
  IconPuzzle,
  IconChevronDown,
  IconSearch,
  IconArrowRight,
  IconAlertTriangle,
  IconArrowLeft,
} from "../components/Icons";
import TactileSwitch from "../components/TactileSwitch";

interface LoaderInfo {
  id: string;
  name: string;
  desc: string;
  tag: string;
  colorClass: string;
  icon: () => any;
}

const LOADER_INFOS: LoaderInfo[] = [
  {
    id: "vanilla",
    name: "Vanilla",
    desc: "Clean official game runtime",
    tag: "Official",
    colorClass: "green",
    icon: () => <IconCube />,
  },
  {
    id: "fabric",
    name: "Fabric",
    desc: "Lightweight & fast modern loader",
    tag: "Popular",
    colorClass: "fabric",
    icon: () => <IconLayers />,
  },
  {
    id: "neoforge",
    name: "NeoForge",
    desc: "Modern 1.20.2+ Forge fork",
    tag: "Modern",
    colorClass: "purple",
    icon: () => <IconBolt />,
  },
  {
    id: "forge",
    name: "Forge",
    desc: "Classic heavyweight modding framework",
    tag: "Classic",
    colorClass: "orange",
    icon: () => <IconAnvil />,
  },
  {
    id: "quilt",
    name: "Quilt",
    desc: "Community fork of Fabric with wide compatibility",
    tag: "Modular",
    colorClass: "quilt",
    icon: () => <IconPuzzle />,
  },
];

const [open, setOpen] = createSignal(false);
const [targetInstanceId, setTargetInstanceId] = createSignal<string | null>(null);

export function openChangeLoaderModal(instanceId: string) {
  setTargetInstanceId(instanceId);
  setOpen(true);
}

export function closeChangeLoaderModal() {
  setOpen(false);
}

export const changeLoaderModalOpen = open;

const ChangeLoaderModal: Component = () => {
  let popoverAnchorRef: HTMLDivElement | undefined;

  const inst = createMemo(() => {
    const id = targetInstanceId();
    if (!id) return null;
    return (instances() || []).find((i) => i.id === id) || null;
  });

  const [selectedLoader, setSelectedLoader] = createSignal<string>("vanilla");
  const [selectedVersion, setSelectedVersion] = createSignal<string | null>(null);
  const [disableMods, setDisableMods] = createSignal(true);
  const [autoConvertMods, setAutoConvertMods] = createSignal(true);
  const [changing, setChanging] = createSignal(false);
  const [conversionProgress, setConversionProgress] = createSignal<ModConversionProgress | null>(null);
  const [versionDropOpen, setVersionDropOpen] = createSignal(false);
  const [versionFilter, setVersionFilter] = createSignal("");
  const [showConfirm, setShowConfirm] = createSignal(false);

  const trackedDownloads = new Map<string, string>();

  let unlistenProgress: UnlistenFn | undefined;
  onMount(async () => {
    unlistenProgress = await listen<ModConversionProgress>("mod-conversion-progress", (event) => {
      setConversionProgress(event.payload);
      const current = inst();
      const targetLoader = selectedLoader();
      const title = event.payload.mod_title;
      const status = event.payload.status;

      if (status === "Downloading...") {
        if (!trackedDownloads.has(title)) {
          const dlId = trackDownload(title, "mod", {
            instanceId: current?.id,
            loader: targetLoader,
            gameVersion: current?.game_version,
          });
          trackedDownloads.set(title, dlId);
        }
      } else if (status === "Converted" || status.includes("failed") || status.includes("disabled")) {
        const dlId = trackedDownloads.get(title);
        if (dlId) {
          completeDownload(dlId, undefined, undefined, {
            instanceId: current?.id,
            loader: targetLoader,
            gameVersion: current?.game_version,
          });
          trackedDownloads.delete(title);
        }
      }
    });
  });

  onCleanup(() => {
    if (unlistenProgress) {
      unlistenProgress();
    }
    for (const dlId of trackedDownloads.values()) {
      completeDownload(dlId);
    }
    trackedDownloads.clear();
  });

  // Supported MC game versions per loader
  const [fabricGameVersions] = createResource(getFabricGameVersions);
  const [quiltGameVersions] = createResource(getQuiltGameVersions);
  const [neoforgeGameVersions] = createResource(getNeoforgeGameVersions);
  const [forgeGameVersions] = createResource(getForgeGameVersions);

  // Loader versions per loader for this instance's game version
  const [fabricVersions] = createResource(getFabricLoaderVersions);
  const [quiltVersions] = createResource(getQuiltLoaderVersions);
  const [neoforgeVersions] = createResource(
    () => (selectedLoader() === "neoforge" ? inst()?.game_version : null),
    (gv) => (gv ? getNeoforgeVersions(gv) : Promise.resolve([]))
  );
  const [forgeVersions] = createResource(
    () => (selectedLoader() === "forge" ? inst()?.game_version : null),
    (gv) => (gv ? getForgeVersions(gv) : Promise.resolve([]))
  );

  // Initialize state whenever modal opens or instance changes
  createEffect(() => {
    if (!open()) return;
    const current = inst();
    if (current) {
      setSelectedLoader(current.loader.type);
      setSelectedVersion(current.loader.version || null);
      setDisableMods(true);
      setAutoConvertMods(true);
      setConversionProgress(null);
      setVersionDropOpen(false);
      setVersionFilter("");
      setShowConfirm(false);
    }
  });

  // Check if loader supports instance's game_version
  const isLoaderCompatible = (loaderId: string): boolean => {
    const gv = inst()?.game_version;
    if (!gv) return true;
    if (loaderId === "vanilla") return true;
    if (loaderId === "fabric") {
      const list = fabricGameVersions();
      return !list || list.length === 0 || list.includes(gv);
    }
    if (loaderId === "quilt") {
      const list = quiltGameVersions();
      return !list || list.length === 0 || list.includes(gv);
    }
    if (loaderId === "neoforge") {
      const list = neoforgeGameVersions();
      return !!list && list.includes(gv);
    }
    if (loaderId === "forge") {
      const list = forgeGameVersions();
      return !list || list.length === 0 || list.includes(gv);
    }
    return true;
  };

  // Available loader versions for the currently selected loader
  const availableLoaderVersions = createMemo((): FabricVersion[] => {
    const l = selectedLoader();
    if (l === "fabric") return fabricVersions() || [];
    if (l === "quilt") return quiltVersions() || [];
    if (l === "neoforge") return neoforgeVersions() || [];
    if (l === "forge") return forgeVersions() || [];
    return [];
  });

  const isVersionLoading = () => {
    const l = selectedLoader();
    if (l === "fabric") return fabricVersions.loading;
    if (l === "quilt") return quiltVersions.loading;
    if (l === "neoforge") return neoforgeVersions.loading;
    if (l === "forge") return forgeVersions.loading;
    return false;
  };

  const formatLoaderVersionDisplay = (ver?: string | null, loader = selectedLoader()): string => {
    if (!ver) return "";
    const gv = inst()?.game_version || "";
    if (loader === "forge" && gv && ver.startsWith(`${gv}-`)) {
      let clean = ver.slice(gv.length + 1);
      if (clean.endsWith(`-${gv}`)) {
        clean = clean.slice(0, clean.length - gv.length - 1);
      }
      return clean;
    }
    return ver;
  };

  const filteredVersions = createMemo(() => {
    const list = availableLoaderVersions();
    const q = versionFilter().trim().toLowerCase();
    if (!q) return list;
    return list.filter((v) => {
      const raw = v.version.toLowerCase();
      const display = formatLoaderVersionDisplay(v.version).toLowerCase();
      const isStable = v.stable ? "stable" : "";
      return raw.includes(q) || display.includes(q) || isStable.includes(q);
    });
  });

  // Auto-pick latest stable version when switching loader
  createEffect(() => {
    const l = selectedLoader();
    const current = inst();
    if (!current) return;

    if (l === "vanilla") {
      setSelectedVersion(null);
      return;
    }

    if (l === current.loader.type && current.loader.version) {
      setSelectedVersion(current.loader.version);
      return;
    }

    const list = availableLoaderVersions();
    if (list.length > 0) {
      const stable = list.find((v) => v.stable) || list[0];
      setSelectedVersion(stable.version);
    }
  });

  // Active mod count
  const activeModCount = () => inst()?.mod_count || 0;

  // Risk & change categorizations
  const isSameLoader = () => selectedLoader() === inst()?.loader.type;
  const isSameVersion = () =>
    selectedVersion() === (inst()?.loader.version || null) ||
    (selectedLoader() === "vanilla" && !inst()?.loader.version);
  const isNoChange = () => isSameLoader() && isSameVersion();
  const isVanillaToModded = () => inst()?.loader.type === "vanilla" && selectedLoader() !== "vanilla";
  const isModdedToVanilla = () => inst()?.loader.type !== "vanilla" && selectedLoader() === "vanilla";
  const isFabricQuiltCross = () =>
    (inst()?.loader.type === "fabric" && selectedLoader() === "quilt") ||
    (inst()?.loader.type === "quilt" && selectedLoader() === "fabric");
  const isIncompatibleCross = () =>
    !isSameLoader() && !isVanillaToModded() && !isModdedToVanilla() && !isFabricQuiltCross();

  // Close version dropdown on outside click
  createEffect(() => {
    if (!versionDropOpen()) return;
    const onDocClick = (e: MouseEvent) => {
      if (popoverAnchorRef && !popoverAnchorRef.contains(e.target as Node)) {
        setVersionDropOpen(false);
        setVersionFilter("");
      }
    };
    const timer = setTimeout(() => {
      document.addEventListener("click", onDocClick);
    }, 10);
    onCleanup(() => {
      clearTimeout(timer);
      document.removeEventListener("click", onDocClick);
    });
  });

  // Close version dropdown or modal on Escape
  createEffect(() => {
    if (!open()) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !changing()) {
        if (versionDropOpen()) {
          setVersionDropOpen(false);
          setVersionFilter("");
        } else if (showConfirm()) {
          setShowConfirm(false);
        } else {
          closeChangeLoaderModal();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    onCleanup(() => document.removeEventListener("keydown", onKey));
  });

  const handleReview = () => {
    const current = inst();
    if (!current || isNoChange() || changing()) return;

    if (gameRunning()) {
      showToast({
        title: "Game running",
        message: "Please close Minecraft before changing the mod loader.",
        type: "error",
      });
      return;
    }

    setShowConfirm(true);
  };

  const handleExecuteApply = async () => {
    const current = inst();
    if (!current || isNoChange() || changing()) return;

    if (gameRunning()) {
      showToast({
        title: "Game running",
        message: "Please close Minecraft before changing the mod loader.",
        type: "error",
      });
      return;
    }

    setChanging(true);
    setConversionProgress(null);
    try {
      const isSwitchingModded = selectedLoader() !== "vanilla" && !isSameLoader();
      const shouldConvert = isSwitchingModded && autoConvertMods() && activeModCount() > 0;

      const result = await changeInstanceLoader(
        current.id,
        selectedLoader(),
        selectedLoader() === "vanilla" ? null : selectedVersion(),
        disableMods(),
        shouldConvert
      );
      await syncInstanceMods(current.id);
      await refetchInstances();

      if (shouldConvert && result) {
        const parts: string[] = [];
        if (result.converted_count > 0) {
          parts.push(`${result.converted_count} mod${result.converted_count === 1 ? "" : "s"} converted`);
        }
        if (result.disabled_count > 0) {
          parts.push(`${result.disabled_count} disabled`);
        }
        const summary = parts.length > 0 ? ` (${parts.join(", ")})` : "";
        showToast({
          title: "Loader switched",
          message: `Switched "${current.name}" to ${loaderLabel(selectedLoader())}${summary}`.trim(),
          type: "success",
          autoCloseMs: 5000,
          action: result.disabled_count > 0 ? {
            label: "View Mods",
            onClick: () => {
              setActiveInstanceId(current.id);
              setInitialInstanceTab("content");
              setActiveScreen("mods");
            },
          } : undefined,
        });
      } else {
        showToast({
          title: "Loader updated",
          message: `Switched "${current.name}" to ${loaderLabel(selectedLoader())} ${selectedVersion() || ""}`.trim(),
          type: "success",
          autoCloseMs: 3500,
        });
      }
      closeChangeLoaderModal();
    } catch (e: any) {
      showToast({
        title: "Failed to change loader",
        message: typeof e === "string" ? e : e?.message || "Unknown error",
        type: "error",
        autoCloseMs: 6000,
      });
    } finally {
      setChanging(false);
      setConversionProgress(null);
      for (const dlId of trackedDownloads.values()) {
        completeDownload(dlId);
      }
      trackedDownloads.clear();
    }
  };

  const ConfirmationBody: Component = () => (
    <>
      {/* 1. Warning Notice Box */}
      <div
        style="padding: 12px 14px; background: var(--warn-soft); border: 1px solid color-mix(in srgb, var(--warn) 45%, var(--border)); border-radius: var(--radius-md); display: flex; flex-direction: column; gap: 8px; box-sizing: border-box;"
      >
        <div style="display: flex; align-items: center; gap: 8px;">
          <div style="color: var(--warn); display: flex; align-items: center; width: 16px; height: 16px; flex-shrink: 0;">
            <IconAlertTriangle />
          </div>
          <span style="font-size: 12px; font-weight: 700; color: var(--warn); letter-spacing: 0.02em;">
            Potential Mod Incompatibilities &amp; Launch Crashes
          </span>
        </div>
        <div style="font-size: 11.5px; color: var(--text); line-height: 1.5;">
          Updating or switching mod loaders can cause game crashes on launch. Loader releases—especially cutting-edge betas and minor revisions—frequently introduce breaking internal API changes, remove legacy fields, or alter bytecode transformers.
        </div>
        <div style="font-size: 11px; color: var(--muted); line-height: 1.45;">
          Installed mods compiled for earlier loader builds may fail to start (<code style="font-family: var(--font-mono); color: var(--warn); font-size: 10.5px;">NoSuchFieldError</code>, <code style="font-family: var(--font-mono); color: var(--warn); font-size: 10.5px;">ClassNotFoundException</code>, mixin conflicts) until their mod authors publish updates.
        </div>
        <div style="padding-top: 6px; border-top: 1px solid rgba(245, 158, 11, 0.2); font-size: 11px; color: var(--muted); display: flex; align-items: center; gap: 6px;">
          <span style="font-weight: 600; color: var(--text);">Safety:</span>
          <span>You can revert to your previous working loader version anytime in this menu, or disable affected mods in the Mods tab.</span>
        </div>
      </div>

      {/* 2. Change Manifest */}
      <div
        style="background: var(--surface-sunken); border: 1px solid var(--border); border-radius: var(--radius-md); padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; box-sizing: border-box;"
      >
        <div style="font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted);">
          Change Manifest
        </div>

        {/* Transition Visual Plate */}
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; background: var(--surface-panel); border: 1px solid var(--border); border-radius: var(--radius-sm);">
          <div style="display: flex; flex-direction: column; gap: 3px; min-width: 0;">
            <span style="font-size: 9.5px; color: var(--muted); text-transform: uppercase; font-weight: 700; letter-spacing: 0.05em;">Current Runtime</span>
            <span style="font-size: 12.5px; font-weight: 700; color: var(--text); font-family: var(--font-mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
              {loaderLabel(inst()!.loader.type)} {inst()!.loader.version ? formatLoaderVersionDisplay(inst()!.loader.version, inst()!.loader.type) : "Default"}
            </span>
          </div>
          <div style="color: var(--text-faint); display: flex; align-items: center; width: 16px; height: 16px; flex-shrink: 0;">
            <IconArrowRight />
          </div>
          <div style="display: flex; flex-direction: column; gap: 3px; align-items: flex-end; min-width: 0;">
            <span style="font-size: 9.5px; color: var(--muted); text-transform: uppercase; font-weight: 700; letter-spacing: 0.05em;">Target Runtime</span>
            <span style="font-size: 12.5px; font-weight: 700; color: var(--accent); font-family: var(--font-mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
              {loaderLabel(selectedLoader())} {selectedLoader() !== "vanilla" && selectedVersion() ? formatLoaderVersionDisplay(selectedVersion()!, selectedLoader()) : "Default"}
            </span>
          </div>
        </div>

        {/* Mods Impact Item */}
        <div style="display: flex; flex-direction: column; gap: 4px; padding-top: 4px;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
            <span style="font-size: 11.5px; font-weight: 700; color: var(--text);">
              Installed Mods Impact ({activeModCount()} active)
            </span>
            <Show when={activeModCount() === 0}>
              <span style="font-size: 9px; font-weight: 800; font-family: var(--font-mono); text-transform: uppercase; color: var(--success); background: var(--success-soft); padding: 1px 6px; border: 1px solid color-mix(in srgb, var(--success) 35%, transparent); border-radius: var(--radius-xs);">Clean</span>
            </Show>
            <Show when={activeModCount() > 0 && isSameLoader() && !isSameVersion()}>
              <span style="font-size: 9px; font-weight: 800; font-family: var(--font-mono); text-transform: uppercase; color: var(--accent); background: var(--accent-soft); padding: 1px 6px; border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent); border-radius: var(--radius-xs);">Preserved</span>
            </Show>
            <Show when={activeModCount() > 0 && isVanillaToModded()}>
              <span style="font-size: 9px; font-weight: 800; font-family: var(--font-mono); text-transform: uppercase; color: var(--success); background: var(--success-soft); padding: 1px 6px; border: 1px solid color-mix(in srgb, var(--success) 35%, transparent); border-radius: var(--radius-xs);">Mod Support Active</span>
            </Show>
            <Show when={activeModCount() > 0 && isModdedToVanilla()}>
              <Show when={disableMods()} fallback={<span style="font-size: 9px; font-weight: 800; font-family: var(--font-mono); text-transform: uppercase; color: var(--danger); background: var(--danger-soft); padding: 1px 6px; border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent); border-radius: var(--radius-xs);">Ignored</span>}>
                <span style="font-size: 9px; font-weight: 800; font-family: var(--font-mono); text-transform: uppercase; color: var(--warn); background: var(--warn-soft); padding: 1px 6px; border: 1px solid color-mix(in srgb, var(--warn) 35%, transparent); border-radius: var(--radius-xs);">Disabling</span>
              </Show>
            </Show>
            <Show when={activeModCount() > 0 && !isSameLoader() && selectedLoader() !== "vanilla" && inst()!.loader.type !== "vanilla"}>
              <Show
                when={autoConvertMods()}
                fallback={
                  disableMods() ? (
                    <span style="font-size: 9px; font-weight: 800; font-family: var(--font-mono); text-transform: uppercase; color: var(--warn); background: var(--warn-soft); padding: 1px 6px; border: 1px solid color-mix(in srgb, var(--warn) 35%, transparent); border-radius: var(--radius-xs);">Disabling All</span>
                  ) : (
                    <span style="font-size: 9px; font-weight: 800; font-family: var(--font-mono); text-transform: uppercase; color: var(--danger); background: var(--danger-soft); padding: 1px 6px; border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent); border-radius: var(--radius-xs);">High Risk</span>
                  )
                }
              >
                <span style="font-size: 9px; font-weight: 800; font-family: var(--font-mono); text-transform: uppercase; color: var(--accent); background: var(--accent-soft); padding: 1px 6px; border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent); border-radius: var(--radius-xs);">Auto-Converting</span>
              </Show>
            </Show>
          </div>

          <div style="font-size: 11px; color: var(--muted); line-height: 1.45;">
            <Show when={activeModCount() === 0}>
              No mods currently installed. Fresh runtime environment will be configured.
            </Show>
            <Show when={activeModCount() > 0 && isSameLoader() && !isSameVersion()}>
              All {activeModCount()} installed mod{activeModCount() === 1 ? "" : "s"} will remain intact. If any mod crashes on launch due to loader bytecode changes, update the mod or downgrade the loader build.
            </Show>
            <Show when={activeModCount() > 0 && isVanillaToModded()}>
              Mod loader will be installed. You will be able to browse and add {loaderLabel(selectedLoader())} mods immediately.
            </Show>
            <Show when={activeModCount() > 0 && isModdedToVanilla()}>
              {disableMods()
                ? `${activeModCount()} active mod${activeModCount() === 1 ? "" : "s"} will be disabled (.jar.disabled) to ensure standard vanilla launch.`
                : `Vanilla Minecraft does not load mods. Active mods will be ignored.`}
            </Show>
            <Show when={activeModCount() > 0 && !isSameLoader() && selectedLoader() !== "vanilla" && inst()!.loader.type !== "vanilla"}>
              {autoConvertMods()
                ? `Will search Modrinth and CurseForge for ${loaderLabel(selectedLoader())} builds of your ${activeModCount()} active mod${activeModCount() === 1 ? "" : "s"}. Incompatible or missing mods will be safely disabled.`
                : disableMods()
                ? `All ${activeModCount()} active mod${activeModCount() === 1 ? "" : "s"} will be disabled (.jar.disabled) to prevent startup crashes.`
                : `All ${activeModCount()} active mod${activeModCount() === 1 ? "" : "s"} will remain enabled. Because they were compiled for ${loaderLabel(inst()!.loader.type)}, they will almost certainly crash on startup.`}
            </Show>
          </div>
        </div>

        {/* Live conversion progress bar if in-progress */}
        <Show when={changing() && conversionProgress()}>
          <div style="padding: 8px 10px; background: var(--surface-panel); border: 1px solid var(--border); border-radius: var(--radius-sm); display: flex; flex-direction: column; gap: 6px;">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
              <span style="font-size: 11px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                {conversionProgress()!.mod_title}
              </span>
              <span style="font-size: 10px; color: var(--accent); font-family: var(--font-mono); font-weight: 600;">
                {conversionProgress()!.status}
              </span>
            </div>
            <div style="width: 100%; height: 4px; background: var(--surface-sunken); border-radius: var(--radius-xs); overflow: hidden;">
              <div
                style={`height: 100%; background: var(--accent); transition: width 0.2s; width: ${
                  conversionProgress()!.total > 0
                    ? Math.round((conversionProgress()!.current / conversionProgress()!.total) * 100)
                    : 0
                }%;`}
              />
            </div>
          </div>
        </Show>
      </div>
    </>
  );

  const ConfirmationFooter: Component = () => (
    <div class="modal-footer" style="display: flex; align-items: center; justify-content: space-between;">
      <button
        type="button"
        class="btn btn--subtle btn--sm"
        onClick={() => setShowConfirm(false)}
        disabled={changing()}
        style="display: flex; align-items: center; gap: 6px;"
      >
        <span style="display: flex; align-items: center; width: 14px; height: 14px;"><IconArrowLeft /></span>
        <span>Back</span>
      </button>

      <div style="display: flex; align-items: center; gap: 8px;">
        <button
          type="button"
          class="btn btn--subtle btn--sm"
          onClick={closeChangeLoaderModal}
          disabled={changing()}
        >
          Cancel
        </button>
        <button
          type="button"
          class={`btn btn--sm ${
            isIncompatibleCross() && activeModCount() > 0 && !autoConvertMods() && !disableMods()
              ? "btn--danger"
              : "btn--primary"
          }`}
          disabled={changing()}
          onClick={handleExecuteApply}
        >
          <Show
            when={!changing()}
            fallback={
              conversionProgress()
                ? `Converting (${conversionProgress()!.current}/${conversionProgress()!.total})...`
                : "Applying changes..."
            }
          >
            {isSameLoader()
              ? `Confirm & Update ${loaderLabel(selectedLoader())}`
              : `Confirm & Switch to ${loaderLabel(selectedLoader())}`}
          </Show>
        </button>
      </div>
    </div>
  );

  return (
    <Show when={open() && inst()}>
      <div class="modal-overlay" onClick={closeChangeLoaderModal}>
        <div
          class="modal"
          style="width: 620px; max-width: 95vw; overflow: visible;"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div class="modal-header">
            <div class="modal-header-left">
              <Show
                when={showConfirm()}
                fallback={<span class="card-section-tag tag-settings-instances">FRAMEWORK</span>}
              >
                <span
                  class="card-section-tag"
                  style="background: rgba(245, 158, 11, 0.15); color: var(--warn); border: 1px solid rgba(245, 158, 11, 0.3);"
                >
                  CONFIRMATION
                </span>
              </Show>
              <div>
                <div class="modal-title">
                  <Show
                    when={showConfirm()}
                    fallback="Change Mod Loader"
                  >
                    {isSameLoader()
                      ? `Confirm ${loaderLabel(selectedLoader())} Update`
                      : `Confirm Switch to ${loaderLabel(selectedLoader())}`}
                  </Show>
                </div>
                <div style="font-size: 11px; color: var(--muted); margin-top: 2px; font-family: var(--font-mono);">
                  <Show
                    when={showConfirm()}
                    fallback={`${inst()!.name} \u00B7 Minecraft ${inst()!.game_version}`}
                  >
                    {`${inst()!.name} \u00B7 Review potential compatibility risks before applying`}
                  </Show>
                </div>
              </div>
            </div>
          </div>

          {/* Body */}
          <div class="modal-body" style="display: flex; flex-direction: column; gap: 14px; overflow: visible;">
            <Show when={!showConfirm()} fallback={<ConfirmationBody />}>
              {/* 1. Loader Selection (Balanced 3+2 Bento Grid) */}
            <div>
              <div class="field-label" style="margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
                <span>Select Modding Framework</span>
                <span style="font-size: 9.5px; color: var(--muted); text-transform: none; font-weight: 500;">5 Available</span>
              </div>
              <div class="loader-grid" style="gap: 8px;">
                <For each={LOADER_INFOS}>
                  {(item) => {
                    const isSelected = () => selectedLoader() === item.id;
                    const isCurrent = () => inst()?.loader.type === item.id;
                    const compatible = () => isLoaderCompatible(item.id);

                    return (
                      <div
                        class="loader-card"
                        classList={{
                          selected: isSelected(),
                          disabled: !compatible(),
                        }}
                        style={!compatible() ? "opacity: 0.45; cursor: not-allowed;" : ""}
                        onClick={() => {
                          if (compatible()) {
                            setSelectedLoader(item.id);
                            setVersionDropOpen(false);
                            setVersionFilter("");
                          }
                        }}
                      >
                        <div class={`loader-card-icon ${item.colorClass}`}>
                          {item.icon()}
                        </div>
                        <div class="loader-card-info" style="min-width: 0; flex: 1;">
                          <div
                            class="loader-card-top"
                            style="display: flex; align-items: center; justify-content: space-between; gap: 4px;"
                          >
                            <span
                              class="loader-card-name"
                              style="font-size: 12.5px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;"
                            >
                              {item.name}
                            </span>
                            <Show
                              when={isCurrent()}
                              fallback={
                                <Show when={!compatible()}>
                                  <span
                                    class="loader-card-tag"
                                    style="background: var(--danger-soft); color: var(--danger); font-size: 8.5px; font-weight: 700; text-transform: uppercase; padding: 1px 5px; border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent); border-radius: var(--radius-xs);"
                                  >
                                    Unsupported
                                  </span>
                                </Show>
                              }
                            >
                              <span
                                class="loader-card-tag"
                                style="background: var(--accent-soft); color: var(--accent); font-size: 8.5px; font-weight: 700; text-transform: uppercase; padding: 1px 5px; border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent); border-radius: var(--radius-xs);"
                              >
                                Current
                              </span>
                            </Show>
                          </div>
                          <div
                            class="loader-card-desc"
                            style="font-size: 10px; line-height: 1.3; margin-top: 1px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;"
                          >
                            {compatible() ? item.desc : `Unsupported on MC ${inst()?.game_version}`}
                          </div>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </div>

            {/* 2. Runtime Specification Plate (Stable Height & Searchable Combobox) */}
            <Show
              when={selectedLoader() !== "vanilla"}
              fallback={
                <div
                  class="setting-row"
                  style="display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; background: var(--surface-panel); border: 1px solid color-mix(in srgb, var(--success) 45%, var(--border)); border-radius: var(--radius-md); min-height: 58px; box-sizing: border-box;"
                >
                  <div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;">
                    <span style="font-size: 12.5px; font-weight: 700; color: var(--text);">
                      Official Vanilla Runtime
                    </span>
                    <span style="font-size: 11px; color: var(--muted); line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                      Standard unmodified Minecraft {inst()?.game_version} execution environment
                    </span>
                  </div>
                  <div style="display: flex; align-items: center; gap: 6px; padding: 4px 8px; background: var(--success-soft); border: 1px solid color-mix(in srgb, var(--success) 35%, transparent); border-radius: var(--radius-xs); color: var(--success); font-size: 10.5px; font-weight: 700; text-transform: uppercase; font-family: var(--font-mono);">
                    DEFAULT
                  </div>
                </div>
              }
            >
              <div
                class="setting-row"
                style="display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; background: var(--surface-panel); border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border)); border-radius: var(--radius-md); min-height: 58px; box-sizing: border-box;"
              >
                <div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;">
                  <span style="font-size: 12.5px; font-weight: 700; color: var(--text);">
                    {loaderLabel(selectedLoader())} Runtime Version
                  </span>
                  <span style="font-size: 11px; color: var(--muted); line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                    {isVersionLoading() ? "Fetching available releases..." : "Select the loader runtime release to use"}
                  </span>
                </div>
                <div style="position: relative; display: inline-flex; flex-shrink: 0;" ref={popoverAnchorRef}>
                  <button
                    type="button"
                    class="btn btn--neutral btn--sm"
                    style="min-width: 150px; justify-content: space-between; font-family: var(--font-mono); font-size: 12px;"
                    disabled={isVersionLoading() || availableLoaderVersions().length === 0}
                    onClick={() => {
                      setVersionDropOpen(!versionDropOpen());
                      setVersionFilter("");
                    }}
                  >
                    <span>{selectedVersion() ? formatLoaderVersionDisplay(selectedVersion()!) : (isVersionLoading() ? "Loading..." : "None")}</span>
                    <IconChevronDown />
                  </button>

                  {/* Searchable Dropdown Popover */}
                  <Show when={versionDropOpen() && availableLoaderVersions().length > 0}>
                    <div
                      class="custom-select-panel"
                      style="position: absolute; right: 0; top: calc(100% + 4px); width: 250px; max-height: 220px; display: flex; flex-direction: column; background: var(--surface-panel); border: 1px solid var(--border-strong); box-shadow: var(--elev-float); z-index: 200; border-radius: var(--radius-md); overflow: hidden;"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {/* Search Input Header */}
                      <div style="padding: 6px 8px; border-bottom: 1px solid var(--border); background: var(--surface-sunken); display: flex; align-items: center; gap: 6px;">
                        <div style="color: var(--muted); display: flex; align-items: center; width: 14px; height: 14px;"><IconSearch /></div>
                        <input
                          type="text"
                          ref={(el) => setTimeout(() => el?.focus(), 50)}
                          placeholder="Filter versions..."
                          value={versionFilter()}
                          onInput={(e) => setVersionFilter(e.currentTarget.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              const list = filteredVersions();
                              if (list.length > 0) {
                                setSelectedVersion(list[0].version);
                                setVersionDropOpen(false);
                                setVersionFilter("");
                              }
                            }
                          }}
                          style="background: transparent; border: none; outline: none; color: var(--text); font-family: var(--font-mono); font-size: 11.5px; width: 100%;"
                        />
                      </div>

                      {/* Version Options List */}
                      <div style="max-height: 175px; overflow-y: auto; display: flex; flex-direction: column;">
                        <For
                          each={filteredVersions()}
                          fallback={
                            <div style="padding: 12px; font-size: 11px; color: var(--muted); text-align: center; font-family: var(--font-mono);">
                              No versions match "{versionFilter()}"
                            </div>
                          }
                        >
                          {(v) => {
                            const isCurrent = () => selectedVersion() === v.version;
                            return (
                              <div
                                class="custom-select-option"
                                style={`padding: 6px 10px; font-size: 11.5px; font-family: var(--font-mono); cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 8px; transition: background 0.1s; ${
                                  isCurrent()
                                    ? "background: color-mix(in srgb, var(--accent) 15%, transparent); color: var(--accent); font-weight: 700;"
                                    : "color: var(--text);"
                                }`}
                                onClick={() => {
                                  setSelectedVersion(v.version);
                                  setVersionDropOpen(false);
                                  setVersionFilter("");
                                }}
                              >
                                <span>{formatLoaderVersionDisplay(v.version)}</span>
                                <Show when={v.stable}>
                                  <span style="font-size: 8.5px; padding: 1px 5px; background: var(--success-soft); color: var(--success); text-transform: uppercase; border: 1px solid color-mix(in srgb, var(--success) 35%, transparent); border-radius: var(--radius-xs); font-family: var(--font); font-weight: 700;">
                                    stable
                                  </span>
                                </Show>
                              </div>
                            );
                          }}
                        </For>
                      </div>
                    </div>
                  </Show>
                </div>
              </div>
            </Show>

            {/* 3. Safeguards & Impact Well (Height-Stable) */}
            <div
              style={`min-height: 84px; padding: 10px 14px; border: 1px solid var(--border); border-radius: var(--radius-md); display: flex; flex-direction: column; justify-content: center; gap: 6px; box-sizing: border-box; transition: background 0.15s, border-color 0.15s; ${
                isNoChange()
                  ? "border-color: var(--border); background: var(--surface-panel);"
                  : isSameLoader() && !isSameVersion()
                  ? "border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); background: color-mix(in srgb, var(--accent) 6%, var(--surface-panel));"
                  : isVanillaToModded()
                  ? "border-color: color-mix(in srgb, var(--success) 45%, var(--border)); background: var(--success-soft);"
                  : isFabricQuiltCross()
                  ? "border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); background: color-mix(in srgb, var(--accent) 6%, var(--surface-panel));"
                  : isModdedToVanilla() && activeModCount() === 0
                  ? "border-color: color-mix(in srgb, var(--success) 45%, var(--border)); background: var(--success-soft);"
                  : isModdedToVanilla() && activeModCount() > 0
                  ? "border-color: color-mix(in srgb, var(--warn) 45%, var(--border)); background: var(--warn-soft);"
                  : isIncompatibleCross() && activeModCount() === 0
                  ? "border-color: color-mix(in srgb, var(--success) 45%, var(--border)); background: var(--success-soft);"
                  : "border-color: color-mix(in srgb, var(--danger) 45%, var(--border)); background: var(--danger-soft);"
              }`}
            >
              {/* Scenario 1: Same loader and version (No changes) */}
              <Show when={isNoChange()}>
                <div style="display: flex; align-items: center; gap: 8px;">
                  <span style="font-size: 9px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; padding: 2px 6px; background: var(--surface-sunken); color: var(--muted); border: 1px solid var(--border); border-radius: var(--radius-xs);">
                    NO CHANGES
                  </span>
                  <span style="font-size: 12px; font-weight: 700; color: var(--text);">
                    Identical Configuration
                  </span>
                </div>
                <div style="font-size: 11.5px; color: var(--muted); line-height: 1.4;">
                  Instance is already running {loaderLabel(inst()!.loader.type)} {inst()!.loader.version || ""}. Select a different loader or version to apply changes.
                </div>
              </Show>

              {/* Scenario 2: Same loader, changing version */}
              <Show when={isSameLoader() && !isSameVersion()}>
                <div style="display: flex; align-items: center; gap: 8px;">
                  <span style="font-size: 9px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; padding: 2px 6px; background: var(--accent-soft); color: var(--accent); border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent); border-radius: var(--radius-xs);">
                    RUNTIME UPDATE
                  </span>
                  <span style="font-size: 12px; font-weight: 700; color: var(--text);">
                    Loader Runtime Update
                  </span>
                </div>
                <div style="font-size: 11.5px; color: var(--muted); line-height: 1.4;">
                  Updating {loaderLabel(selectedLoader())} from <strong style="font-family:var(--font-mono); color: var(--text);">{formatLoaderVersionDisplay(inst()!.loader.version || "default", inst()!.loader.type)}</strong> to <strong style="font-family:var(--font-mono); color: var(--text);">{formatLoaderVersionDisplay(selectedVersion() || "")}</strong>. Installed mods will remain intact.
                </div>
              </Show>

              {/* Scenario 3: Vanilla -> Modded */}
              <Show when={isVanillaToModded()}>
                <div style="display: flex; align-items: center; gap: 8px;">
                  <span style="font-size: 9px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; padding: 2px 6px; background: var(--success-soft); color: var(--success); border: 1px solid color-mix(in srgb, var(--success) 35%, transparent); border-radius: var(--radius-xs);">
                    ENABLING MODS
                  </span>
                  <span style="font-size: 12px; font-weight: 700; color: var(--text);">
                    Enabling Mod Support
                  </span>
                </div>
                <div style="font-size: 11.5px; color: var(--muted); line-height: 1.4;">
                  Switching to {loaderLabel(selectedLoader())} activates mod support for this instance. You will be able to browse and install {loaderLabel(selectedLoader())} mods directly.
                </div>
              </Show>

              {/* Scenario 4: Modded -> Vanilla */}
              <Show when={isModdedToVanilla()}>
                <Show
                  when={activeModCount() > 0}
                  fallback={
                    <>
                      <div style="display: flex; align-items: center; gap: 8px;">
                        <span style="font-size: 9px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; padding: 2px 6px; background: var(--success-soft); color: var(--success); border: 1px solid color-mix(in srgb, var(--success) 35%, transparent); border-radius: var(--radius-xs);">
                          SAFE SWITCH
                        </span>
                        <span style="font-size: 12px; font-weight: 700; color: var(--text);">
                          Switching to Vanilla
                        </span>
                      </div>
                      <div style="font-size: 11.5px; color: var(--muted); line-height: 1.4;">
                        No mods are currently active on this instance. Switching to Vanilla is completely safe.
                      </div>
                    </>
                  }
                >
                  <div style="display: flex; align-items: center; gap: 8px;">
                    <span style="font-size: 9px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; padding: 2px 6px; background: var(--warn-soft); color: var(--warn); border: 1px solid color-mix(in srgb, var(--warn) 35%, transparent); border-radius: var(--radius-xs);">
                      VANILLA RUNTIME
                    </span>
                    <span style="font-size: 12px; font-weight: 700; color: var(--text);">
                      Vanilla Does Not Run Mods
                    </span>
                  </div>
                  <div style="font-size: 11.5px; color: var(--muted); line-height: 1.4;">
                    You have <strong style="color:var(--text);">{activeModCount()} active mod{activeModCount() === 1 ? "" : "s"}</strong>. Vanilla Minecraft will ignore them and cannot load modded content.
                  </div>
                  <div
                    style="margin-top: 4px; padding-top: 6px; border-top: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; user-select: none;"
                    onClick={() => setDisableMods(!disableMods())}
                  >
                    <span style="font-size: 11.5px; font-weight: 600; color: var(--text);">
                      Disable {activeModCount()} active mod{activeModCount() === 1 ? "" : "s"} (renames to .disabled)
                    </span>
                    <TactileSwitch
                      checked={disableMods()}
                      onChange={setDisableMods}
                      aria-label="Disable active mods"
                    />
                  </div>
                </Show>
              </Show>

              {/* Scenario 5: Fabric <-> Quilt */}
              <Show when={isFabricQuiltCross()}>
                <div style="display: flex; align-items: center; gap: 8px;">
                  <span style="font-size: 9px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; padding: 2px 6px; background: var(--accent-soft); color: var(--accent); border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent); border-radius: var(--radius-xs);">
                    CROSS COMPATIBLE
                  </span>
                  <span style="font-size: 12px; font-weight: 700; color: var(--text);">
                    Shared Ecosystem
                  </span>
                </div>
                <div style="font-size: 11.5px; color: var(--muted); line-height: 1.4;">
                  Quilt and Fabric share high compatibility. Most mods continue to work normally, though individual mods may require targeted builds.
                </div>
                <Show when={activeModCount() > 0}>
                  <div
                    style="margin-top: 4px; padding-top: 6px; border-top: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; user-select: none;"
                    onClick={() => setAutoConvertMods(!autoConvertMods())}
                  >
                    <div style="display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1;">
                      <span style="font-size: 11.5px; font-weight: 600; color: var(--text);">
                        Auto-convert compatible mods (Recommended)
                      </span>
                      <span style="font-size: 10px; color: var(--muted); line-height: 1.3;">
                        Verify and fetch {loaderLabel(selectedLoader())} builds for {activeModCount()} active mod{activeModCount() === 1 ? "" : "s"}.
                      </span>
                    </div>
                    <TactileSwitch
                      checked={autoConvertMods()}
                      onChange={setAutoConvertMods}
                      aria-label="Auto-convert compatible mods"
                    />
                  </div>
                </Show>
              </Show>

              {/* Scenario 6: Incompatible Loader Architecture */}
              <Show when={isIncompatibleCross()}>
                <Show
                  when={activeModCount() > 0}
                  fallback={
                    <>
                      <div style="display: flex; align-items: center; gap: 8px;">
                        <span style="font-size: 9px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; padding: 2px 6px; background: var(--success-soft); color: var(--success); border: 1px solid color-mix(in srgb, var(--success) 35%, transparent); border-radius: var(--radius-xs);">
                          SAFE SWITCH
                        </span>
                        <span style="font-size: 12px; font-weight: 700; color: var(--text);">
                          Safe Loader Switch
                        </span>
                      </div>
                      <div style="font-size: 11.5px; color: var(--muted); line-height: 1.4;">
                        No mods are currently active on this instance. Switching to {loaderLabel(selectedLoader())} is completely safe.
                      </div>
                    </>
                  }
                >
                  <div style="display: flex; align-items: center; gap: 8px;">
                    <span style="font-size: 9px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; padding: 2px 6px; background: var(--danger-soft); color: var(--danger); border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent); border-radius: var(--radius-xs);">
                      ARCHITECTURE MISMATCH
                    </span>
                    <span style="font-size: 12px; font-weight: 700; color: var(--text);">
                      Incompatible Mod Architecture
                    </span>
                  </div>
                  <div style="font-size: 11.5px; color: var(--muted); line-height: 1.4;">
                    You have <strong style="color:var(--text);">{activeModCount()} active mod{activeModCount() === 1 ? "" : "s"}</strong> built for {loaderLabel(inst()!.loader.type)}. They cannot run on {loaderLabel(selectedLoader())} and will crash on launch.
                  </div>
                  <div
                    style="margin-top: 4px; padding-top: 6px; border-top: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; user-select: none;"
                    onClick={() => setAutoConvertMods(!autoConvertMods())}
                  >
                    <div style="display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1;">
                      <span style="font-size: 11.5px; font-weight: 600; color: var(--text);">
                        Auto-convert compatible mods (Recommended)
                      </span>
                      <span style="font-size: 10px; color: var(--muted); line-height: 1.3;">
                        Downloads {loaderLabel(selectedLoader())} builds from Modrinth/CurseForge; disables mods without a build.
                      </span>
                    </div>
                    <TactileSwitch
                      checked={autoConvertMods()}
                      onChange={setAutoConvertMods}
                      aria-label="Auto-convert compatible mods"
                    />
                  </div>
                  <Show when={!autoConvertMods()}>
                    <div
                      style="margin-top: 4px; padding-top: 6px; border-top: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; user-select: none;"
                      onClick={() => setDisableMods(!disableMods())}
                    >
                      <span style="font-size: 11.5px; font-weight: 600; color: var(--text);">
                        Disable {activeModCount()} incompatible mod{activeModCount() === 1 ? "" : "s"}
                      </span>
                      <TactileSwitch
                        checked={disableMods()}
                        onChange={setDisableMods}
                        aria-label="Disable incompatible mods"
                      />
                    </div>
                  </Show>
                </Show>
              </Show>

              {/* In-progress live conversion indicator */}
              <Show when={changing() && conversionProgress()}>
                <div style="margin-top: 4px; padding: 6px 10px; background: var(--surface-sunken); border: 1px solid var(--border); border-radius: var(--radius-sm); display: flex; align-items: center; justify-content: space-between; gap: 8px;">
                  <div style="display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1;">
                    <span style="font-size: 11px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                      {conversionProgress()!.mod_title}
                    </span>
                  </div>
                  <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0;">
                    <span style="font-size: 10px; color: var(--accent); font-family: var(--font-mono); font-weight: 600;">
                      {conversionProgress()!.status}
                    </span>
                    <span style="font-size: 9.5px; color: var(--muted); font-family: var(--font-mono);">
                      {conversionProgress()!.current}/{conversionProgress()!.total}
                    </span>
                  </div>
                </div>
              </Show>
            </div>
            </Show>
          </div>

          {/* Footer */}
          <Show when={!showConfirm()} fallback={<ConfirmationFooter />}>
            <div class="modal-footer" style="display: flex; align-items: center; justify-content: space-between;">
              {/* Real-time transition summary */}
              <div style="font-size: 11px; color: var(--muted); font-family: var(--font-mono); display: flex; align-items: center; gap: 6px;">
                <Show
                  when={!isNoChange()}
                  fallback={<span style="color: var(--text-faint);">No modifications pending</span>}
                >
                  <span>
                    {loaderLabel(inst()!.loader.type)}
                    {inst()!.loader.type !== "vanilla" && inst()!.loader.version ? ` ${formatLoaderVersionDisplay(inst()!.loader.version!, inst()!.loader.type)}` : ""}
                  </span>
                  <span style="color: var(--text-faint); display: flex; align-items: center;"><IconArrowRight /></span>
                  <span style="color: var(--accent); font-weight: 600;">
                    {loaderLabel(selectedLoader())}
                    {selectedLoader() !== "vanilla" && selectedVersion() ? ` ${formatLoaderVersionDisplay(selectedVersion()!, selectedLoader())}` : ""}
                  </span>
                </Show>
              </div>

              {/* Actions */}
              <div style="display: flex; align-items: center; gap: 8px;">
                <button
                  class="btn btn--subtle btn--sm"
                  onClick={closeChangeLoaderModal}
                  disabled={changing()}
                >
                  Cancel
                </button>
                <button
                  class={`btn btn--sm ${
                    isIncompatibleCross() && activeModCount() > 0 && !autoConvertMods() && !disableMods()
                      ? "btn--danger"
                      : "btn--primary"
                  }`}
                  disabled={
                    isNoChange() ||
                    !isLoaderCompatible(selectedLoader()) ||
                    changing() ||
                    (selectedLoader() !== "vanilla" && (!selectedVersion() || isVersionLoading()))
                  }
                  onClick={handleReview}
                >
                  <Show
                    when={!changing()}
                    fallback={
                      conversionProgress()
                        ? `Converting (${conversionProgress()!.current}/${conversionProgress()!.total})...`
                        : "Applying changes..."
                    }
                  >
                    {isSameLoader()
                      ? `Update ${loaderLabel(selectedLoader())}`
                      : `Switch to ${loaderLabel(selectedLoader())}`}
                  </Show>
                </button>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </Show>
  );
};

export default ChangeLoaderModal;
