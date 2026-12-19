// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, Show, For, onMount, onCleanup, createMemo } from "solid-js";
import { setActiveScreen } from "../App";
import { importCfZip, importMrpack, previewShareCode, importShareCode, ShareCodePreview } from "../ipc/commands";
import { enqueueModpack } from "../services/modpackQueue";
import { open } from "@tauri-apps/plugin-dialog";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { loaderBadgeClass, loaderLabel } from "../lib/loader";
import { resolveAssetUrl } from "../lib/assets";
import {
  IconModrinth,
  IconCurseForge,
  IconUpload,
  IconFileText,
  IconCheck,
  IconX,
  IconAlertTriangle,
  IconShare2,
  IconSearch,
  IconPackage,
  IconPuzzle,
  IconClipboard,
  IconArrowLeft,
  IconFolderOpen,
} from "../components/Icons";

type ImportPlatform = "modrinth" | "curseforge" | "sharecode";

interface SourceOption {
  id: ImportPlatform;
  title: string;
  ext: string;
  desc: string;
}

const SOURCE_OPTIONS: SourceOption[] = [
  { id: "modrinth", title: "Modrinth Pack", ext: ".mrpack", desc: "Signed manifest & hashes" },
  { id: "curseforge", title: "CurseForge Pack", ext: ".zip", desc: "Exported profile archive" },
  { id: "sharecode", title: "Share Code", ext: "VML", desc: "Vermeil instance token" },
];

function renderSourceIcon(id: ImportPlatform) {
  switch (id) {
    case "modrinth": return <IconModrinth />;
    case "curseforge": return <IconCurseForge />;
    case "sharecode": return <IconShare2 />;
  }
}

const ImportInstance: Component = () => {
  const [activePlatform, setActivePlatform] = createSignal<ImportPlatform>("modrinth");
  const [selectedPath, setSelectedPath] = createSignal<string | null>(null);
  const [shareCodeText, setShareCodeText] = createSignal<string>("");
  const [sharePreview, setSharePreview] = createSignal<ShareCodePreview | null>(null);
  const [isScanned, setIsScanned] = createSignal(false);
  const [scanning, setScanning] = createSignal(false);
  const [isDragging, setIsDragging] = createSignal(false);
  const [importing, setImporting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const selectedFileName = createMemo(() => {
    const path = selectedPath();
    if (!path) return "";
    return path.split(/[\\/]/).pop() || "";
  });

  const selectedPackName = createMemo(() =>
    selectedFileName().replace(/\.(mrpack|zip)$/i, "")
  );

  const isReadyToImport = () =>
    activePlatform() === "sharecode" ? isScanned() && !!sharePreview() : !!selectedPath();

  const selectPlatform = (platform: ImportPlatform) => {
    setActivePlatform(platform);
    setError(null);
    if (platform === "modrinth" && selectedPath()?.toLowerCase().endsWith(".zip")) {
      setSelectedPath(null);
    } else if (platform === "curseforge" && selectedPath()?.toLowerCase().endsWith(".mrpack")) {
      setSelectedPath(null);
    }
  };

  const handleShareCodeInput = (raw: string) => {
    setShareCodeText(raw);
    setIsScanned(false);
    setSharePreview(null);
    setError(null);
  };

  const handleScanCode = async () => {
    const trimmed = shareCodeText().trim();
    if (!trimmed) {
      setError("Please paste a share code to scan.");
      return;
    }
    setScanning(true);
    setError(null);
    try {
      const p = await previewShareCode(trimmed);
      setSharePreview(p);
      setIsScanned(true);
    } catch (e: any) {
      setSharePreview(null);
      setIsScanned(false);
      setError(typeof e === "string" ? e : e?.message || "Invalid or expired share code.");
    } finally {
      setScanning(false);
    }
  };

  const handlePasteClipboard = async () => {
    try {
      const text = await readText();
      if (text && text.trim()) {
        handleShareCodeInput(text.trim());
        return;
      }
    } catch {
      try {
        const text = await navigator.clipboard.readText();
        if (text && text.trim()) {
          handleShareCodeInput(text.trim());
          return;
        }
      } catch {
        setError("Could not read from clipboard. Paste manually with Ctrl+V.");
        return;
      }
    }
    setError("Clipboard is empty.");
  };

  const handleSelectFile = (path: string) => {
    setError(null);
    const lower = path.toLowerCase();
    if (lower.endsWith(".mrpack")) {
      setActivePlatform("modrinth");
      setSelectedPath(path);
    } else if (lower.endsWith(".zip")) {
      setActivePlatform("curseforge");
      setSelectedPath(path);
    } else {
      setError("Unsupported format. Select a .mrpack (Modrinth) or .zip (CurseForge) archive.");
    }
  };

  const handleBrowse = async () => {
    setError(null);
    try {
      const isModrinth = activePlatform() === "modrinth";
      const selected = await open({
        multiple: false,
        filters: isModrinth
          ? [
              { name: "Modrinth Modpack (.mrpack)", extensions: ["mrpack"] },
              { name: "All Supported Archives", extensions: ["mrpack", "zip"] },
            ]
          : [
              { name: "CurseForge Export (.zip)", extensions: ["zip"] },
              { name: "All Supported Archives", extensions: ["zip", "mrpack"] },
            ],
      });

      if (selected && typeof selected === "string") {
        handleSelectFile(selected);
      }
    } catch (e: any) {
      console.error("Failed to open file picker:", e);
      setError(typeof e === "string" ? e : e.message || "Failed to open file browser");
    }
  };

  const handleImport = async () => {
    if (activePlatform() === "sharecode") {
      const code = shareCodeText().trim();
      const preview = sharePreview();
      if (!code || !preview) {
        setError("Please scan a valid share code first.");
        return;
      }
      setError(null);
      setImporting(true);
      try {
        setActiveScreen("library");
        enqueueModpack({
          projectId: `sharecode:${Date.now()}`,
          title: preview.name || "Shared Instance",
          category: "modpack",
          meta: {
            iconUrl: preview.icon_url ?? undefined,
            loader: preview.loader_type,
            gameVersion: preview.game_version,
            versionNumber: "VML Share Code",
            author: "Vermeil Share Code",
          },
          execute: () => importShareCode(code),
        });
        setImporting(false);
      } catch (e: any) {
        setError(typeof e === "string" ? e : e?.message || "Failed to start share code import");
        setImporting(false);
      }
      return;
    }

    const path = selectedPath();
    if (!path) {
      setError("Please select an archive to import.");
      return;
    }

    const lower = path.toLowerCase();
    const isMrpack = lower.endsWith(".mrpack");
    const isZip = lower.endsWith(".zip");

    if (!isMrpack && !isZip) {
      setError("Unsupported format. Select a .mrpack (Modrinth) or .zip (CurseForge) archive.");
      return;
    }

    if (activePlatform() === "modrinth" && !isMrpack) {
      setError("Selected a .zip file on the Modrinth tab. Switch to CurseForge or pick a .mrpack file.");
      return;
    }

    if (activePlatform() === "curseforge" && !isZip) {
      setError("Selected a .mrpack file on the CurseForge tab. Switch to Modrinth or pick a .zip file.");
      return;
    }

    setError(null);
    setImporting(true);

    try {
      const platform = activePlatform();
      const title = selectedPackName() || (platform === "modrinth" ? "Modrinth pack" : "CurseForge pack");

      setActiveScreen("library");

      enqueueModpack({
        projectId: path,
        title,
        category: "modpack",
        meta: {
          iconUrl: undefined,
          loader: undefined,
          gameVersion: undefined,
          versionNumber: undefined,
          author: undefined,
        },
        execute: () => (platform === "modrinth" ? importMrpack(path) : importCfZip(path)),
      });

      setImporting(false);
    } catch (e: any) {
      console.error("Import failed:", e);
      setError(typeof e === "string" ? e : e.message || "Failed to start import");
      setImporting(false);
    }
  };

  let unlistenDrag: (() => void) | undefined;
  let isUnmounted = false;

  onMount(() => {
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (isUnmounted) return;
        if (event.payload.type === "over") {
          setIsDragging(true);
        } else if (event.payload.type === "leave") {
          setIsDragging(false);
        } else if (event.payload.type === "drop") {
          setIsDragging(false);
          const paths = event.payload.paths;
          if (paths && paths.length > 0) {
            handleSelectFile(paths[0]);
          }
        }
      })
      .then((unlisten) => {
        if (isUnmounted) {
          unlisten();
        } else {
          unlistenDrag = unlisten;
        }
      })
      .catch((e) => {
        console.warn("Drag-and-drop listener unavailable:", e);
      });
  });

  onCleanup(() => {
    isUnmounted = true;
    if (unlistenDrag) unlistenDrag();
  });

  const previewTitle = () => {
    if (activePlatform() === "sharecode") return sharePreview()?.name || "Vermeil Share Code";
    return selectedPackName() || (activePlatform() === "modrinth" ? "Modrinth Pack" : "CurseForge Pack");
  };

  const previewSubtitle = () => {
    if (activePlatform() === "sharecode") {
      const p = sharePreview();
      return p
        ? `${p.is_modpack ? `${p.base_pack_platform || "Official"} Modpack` : "Custom Collection"} · ${p.total_count} items`
        : "Paste a VML token to preview";
    }
    return selectedFileName() || `Drop a ${activePlatform() === "modrinth" ? ".mrpack" : ".zip"} archive`;
  };

  const previewIconSrc = () => {
    if (activePlatform() !== "sharecode") return undefined;
    return resolveAssetUrl(sharePreview()?.icon_url);
  };

  const previewBannerMod = () => {
    if (activePlatform() === "sharecode") {
      return sharePreview()?.loader_type || "sharecode";
    }
    return activePlatform();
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
            <h1 class="setup-title">Import Instance</h1>
            <p class="setup-subtitle">
              Import a Modrinth .mrpack, CurseForge .zip, or Vermeil Share Code
            </p>
          </div>
        </div>

        <span
          class="setup-status-pill"
          classList={{ "setup-status-pill--ready": isReadyToImport() }}
        >
          <span class="setup-status-dot" />
          <span>
            {isReadyToImport()
              ? "Ready"
              : activePlatform() === "sharecode"
                ? "Awaiting Scan"
                : "Awaiting File"}
          </span>
        </span>
      </header>

      {/* ── Two-Column Flush-Bottom Workbench ── */}
      <div class="setup-layout">
        {/* Left: Unified Banded Panel with Locked Stage Height */}
        <div class="setup-workbench">
          {/* Band 1: Source Format Strip */}
          <section class="setup-band">
            <div class="setup-band-head">
              <span class="setup-card-label">Source Format</span>
              <span class="setup-card-meta">Drag &amp; drop auto-detects .mrpack and .zip</span>
            </div>

            <div class="imp-source-strip" role="radiogroup" aria-label="Import source format">
              <For each={SOURCE_OPTIONS}>
                {(opt) => {
                  const selected = () => activePlatform() === opt.id;
                  return (
                    <div
                      class={`imp-source-tile imp-source-tile--${opt.id}`}
                      classList={{ selected: selected() }}
                      role="radio"
                      aria-checked={selected()}
                      tabIndex={0}
                      onClick={() => selectPlatform(opt.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          selectPlatform(opt.id);
                        }
                      }}
                    >
                      <div class={`imp-source-icon imp-source-icon--${opt.id}`}>
                        {renderSourceIcon(opt.id)}
                      </div>
                      <div class="imp-source-text">
                        <div class="imp-source-top">
                          <span class="imp-source-title">{opt.title}</span>
                          <span class="imp-source-ext">{opt.ext}</span>
                        </div>
                        <span class="imp-source-desc">{opt.desc}</span>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </section>

          {/* Band 2: Locked-Height Stage (Archive Dropzone OR Share Code Inspector — NEVER expands outer panel) */}
          <section class="setup-band setup-band--stage">
            <div class="setup-band-head">
              <span class="setup-card-label">
                {activePlatform() === "sharecode" ? "Share Code Inspector" : "Archive File"}
              </span>
              <span class="setup-card-meta">
                {activePlatform() === "sharecode"
                  ? sharePreview()
                    ? `${sharePreview()!.mod_count} Mods · ${sharePreview()!.shader_count} Shaders · ${sharePreview()!.resourcepack_count} Packs`
                    : "Vermeil VML blueprint"
                  : activePlatform() === "modrinth"
                    ? "Modrinth .mrpack"
                    : "CurseForge .zip export"}
              </span>
            </div>

            <Show
              when={activePlatform() === "sharecode"}
              fallback={
                <div class="imp-stage-body">
                  <Show
                    when={selectedPath()}
                    fallback={
                      <div
                        class={`imp-dropzone imp-dropzone--${activePlatform()}`}
                        classList={{ dragging: isDragging() }}
                        onClick={handleBrowse}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            handleBrowse();
                          }
                        }}
                        tabIndex={0}
                        role="button"
                        aria-label={`Browse for ${activePlatform() === "modrinth" ? ".mrpack" : ".zip"} archive`}
                      >
                        <div class={`imp-dropzone-icon imp-source-icon--${activePlatform()}`}>
                          <IconUpload />
                        </div>
                        <div class="imp-dropzone-title">
                          {isDragging()
                            ? "Release to load archive"
                            : `Drop your ${activePlatform() === "modrinth" ? ".mrpack" : ".zip"} file here`}
                        </div>
                        <div class="imp-dropzone-sub">
                          Or click anywhere in this area to browse local files
                        </div>
                      </div>
                    }
                  >
                    <div
                      class={`imp-loaded-stage imp-loaded-stage--${activePlatform()}`}
                      classList={{ dragging: isDragging() }}
                    >
                      <div class={`imp-loaded-file imp-loaded-file--${activePlatform()}`}>
                        <div class={`imp-loaded-icon imp-source-icon--${activePlatform()}`}>
                          <IconFileText />
                        </div>
                        <div class="imp-loaded-meta">
                          <div class="imp-loaded-name">{selectedFileName()}</div>
                          <div class="imp-loaded-path">{selectedPath()}</div>
                        </div>
                        <div class="imp-loaded-actions">
                          <button
                            type="button"
                            class="btn btn--sm btn--subtle"
                            onClick={handleBrowse}
                            disabled={importing()}
                          >
                            <IconFolderOpen />
                            <span>Change</span>
                          </button>
                          <button
                            type="button"
                            class="btn btn--sm btn--subtle imp-icon-btn tip-right"
                            data-tip="Remove file"
                            aria-label="Remove selected file"
                            onClick={() => {
                              setSelectedPath(null);
                              setError(null);
                            }}
                            disabled={importing()}
                          >
                            <IconX />
                          </button>
                        </div>
                      </div>
                      <span class="imp-loaded-hint">
                        Drop another archive anywhere on this window to replace it
                      </span>
                    </div>
                  </Show>

                  <div class="imp-inline-tip">
                    <Show
                      when={activePlatform() === "modrinth"}
                      fallback={
                        <span>
                          <strong>How to export from CurseForge App:</strong> Open the pack → click the{" "}
                          <strong>⋮</strong> menu → <strong>Export Profile</strong> → drop the resulting{" "}
                          <code>.zip</code> above.
                        </span>
                      }
                    >
                      <span>
                        <strong>Where to get .mrpack files:</strong> Download any modpack release from Modrinth
                        or export an existing pack — includes direct CDN links and SHA verification.
                      </span>
                    </Show>
                  </div>
                </div>
              }
            >
              {/* Share Code Locked Stage: Fixed Input + Internally Scrolling Inspector Well + Fixed Tip */}
              <div class="imp-stage-body">
                <div class="imp-code-row">
                  <input
                    type="text"
                    class="field-control field-control--text imp-code-input"
                    placeholder="Paste share code (e.g. VML-XXXX-XXXX)"
                    value={shareCodeText()}
                    onInput={(e) => handleShareCodeInput(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (!isScanned()) {
                          handleScanCode();
                        } else if (isReadyToImport()) {
                          handleImport();
                        }
                      }
                    }}
                    spellcheck={false}
                  />
                  <Show
                    when={shareCodeText().trim().length > 0}
                    fallback={
                      <button
                        type="button"
                        class="btn btn--neutral imp-square-btn tip-right"
                        data-tip="Paste from clipboard"
                        aria-label="Paste share code from clipboard"
                        onClick={handlePasteClipboard}
                        disabled={scanning() || importing()}
                      >
                        <IconClipboard />
                      </button>
                    }
                  >
                    <button
                      type="button"
                      class="btn btn--neutral imp-square-btn tip-right"
                      data-tip="Clear code"
                      aria-label="Clear share code"
                      onClick={() => handleShareCodeInput("")}
                      disabled={scanning() || importing()}
                    >
                      <IconX />
                    </button>
                  </Show>
                </div>

                {/* Locked-height Inspector Well: Empty placeholder ↔ Internally scrolled mod list */}
                <div class="imp-share-well">
                  <Show
                    when={sharePreview()}
                    fallback={
                      <div class="imp-share-empty">
                        <div class="imp-share-empty-icon">
                          <IconPackage />
                        </div>
                        <div class="imp-share-empty-title">
                          {scanning() ? "Scanning share code..." : "Ready to inspect blueprint"}
                        </div>
                        <div class="imp-share-empty-sub">
                          {scanning()
                            ? "Resolving loader, version, and included packages"
                            : "Paste a VML token above and click Scan Code to review all mods, shaders, and resource packs here."}
                        </div>
                      </div>
                    }
                  >
                    {(p) => (
                      <div class="imp-share-preview">
                        <div class="imp-share-head">
                          <div class="imp-share-thumb">
                            <Show when={resolveAssetUrl(p().icon_url)} fallback={<IconPackage />}>
                              {(src) => <img src={src()} alt="" draggable={false} />}
                            </Show>
                          </div>
                          <div class="imp-share-info">
                            <div class="imp-share-name">{p().name}</div>
                            <div class="imp-share-sub">
                              {loaderLabel(p().loader_type)} {p().loader_version || ""} · Minecraft {p().game_version}
                            </div>
                          </div>
                          <span
                            class="imp-share-kind"
                            classList={{ "imp-share-kind--pack": p().is_modpack }}
                          >
                            {p().is_modpack
                              ? p().base_pack_platform
                                ? `${p().base_pack_platform} Pack`
                                : "Official Pack"
                              : "Custom Collection"}
                          </span>
                        </div>

                        <Show when={p().is_modpack}>
                          <div class="imp-share-note">
                            Official modpack ({p().mod_count} mods). Mods, configs, and overrides will be
                            fetched directly from {p().base_pack_platform || "the official API"}.
                          </div>
                        </Show>

                        <Show when={p().offline_partial}>
                          <div class="imp-share-note">
                            Offline preview — some package names could not be fetched. Connect to the
                            internet before importing.
                          </div>
                        </Show>

                        <Show
                          when={p().items.length > 0}
                          fallback={
                            <div class="imp-share-empty imp-share-empty--compact">
                              <div class="imp-share-empty-sub">
                                No extra custom modifications layered on top of this modpack.
                              </div>
                            </div>
                          }
                        >
                          <div class="imp-share-list-head">
                            <span>
                              {p().is_modpack
                                ? `Added Content (+${p().items.length})`
                                : `Included Content (${p().items.length})`}
                            </span>
                            <span class="imp-share-counts">Scroll to inspect</span>
                          </div>
                          <div class="imp-share-items">
                            <For each={p().items}>
                              {(item) => (
                                <div
                                  class="imp-share-item"
                                  classList={{ "imp-share-item--disabled": !item.enabled }}
                                >
                                  <div class="imp-share-item-icon">
                                    <Show when={resolveAssetUrl(item.icon_url)} fallback={<IconPuzzle />}>
                                      {(src) => <img src={src()} alt="" draggable={false} />}
                                    </Show>
                                  </div>
                                  <div class="imp-share-item-main">
                                    <span class="imp-share-item-name">{item.name}</span>
                                    <Show when={item.version}>
                                      <span class="imp-share-item-ver">{item.version}</span>
                                    </Show>
                                  </div>
                                  <div class="imp-share-item-tags">
                                    <span class="imp-share-item-cat">
                                      {item.category === "shader"
                                        ? "Shader"
                                        : item.category === "resourcepack"
                                          ? "Pack"
                                          : item.category === "datapack"
                                            ? "Datapack"
                                            : "Mod"}
                                    </span>
                                    <Show when={!item.enabled}>
                                      <span class="imp-share-item-off">Off</span>
                                    </Show>
                                  </div>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                      </div>
                    )}
                  </Show>
                </div>

                <div class="imp-inline-tip">
                  <span>
                    <strong>Generate a code:</strong> Open any instance in your Library and click the{" "}
                    <strong>Share</strong> icon in the top bar.
                  </span>
                </div>
              </div>
            </Show>
          </section>
        </div>

        {/* Right: Flush-Height Cartridge Preview & Action Dock */}
        <aside class="setup-sidebar">
          <div class="setup-summary-card">
            {/* Library-matched Preview Cartridge */}
            <div class={`setup-preview-cartridge setup-preview-cartridge--${previewBannerMod()}`}>
              <div class="setup-preview-banner">
                <div class={`setup-preview-icon imp-source-icon--${activePlatform()}`}>
                  <Show when={previewIconSrc()} fallback={renderSourceIcon(activePlatform())}>
                    {(src) => <img src={src()} alt="" draggable={false} />}
                  </Show>
                </div>
                <div class="setup-preview-pills">
                  <Show
                    when={activePlatform() === "sharecode" && sharePreview()}
                    fallback={
                      <span class={`imp-format-pill imp-format-pill--${activePlatform()}`}>
                        {activePlatform() === "modrinth"
                          ? "Modrinth .mrpack"
                          : activePlatform() === "curseforge"
                            ? "CurseForge .zip"
                            : "VML Share Code"}
                      </span>
                    }
                  >
                    {(p) => (
                      <span class={`badge ${loaderBadgeClass(p().loader_type)}`}>
                        {loaderLabel(p().loader_type)} {p().game_version}
                      </span>
                    )}
                  </Show>
                </div>
              </div>
              <div class="setup-preview-body">
                <div class="setup-preview-name">{previewTitle()}</div>
                <div class="setup-preview-sub">{previewSubtitle()}</div>
              </div>
            </div>

            {/* Compact Spec Readout */}
            <div class="setup-spec-list">
              <div class="setup-spec-row">
                <span class="setup-spec-k">Source</span>
                <span class={`setup-spec-v imp-spec-v--${activePlatform()}`}>
                  {activePlatform() === "sharecode"
                    ? "Vermeil Share Code"
                    : activePlatform() === "modrinth"
                      ? "Modrinth"
                      : "CurseForge"}
                </span>
              </div>
              <div class="setup-spec-row">
                <span class="setup-spec-k">
                  {activePlatform() === "sharecode" ? "Type" : "Format"}
                </span>
                <span class="setup-spec-v">
                  {activePlatform() === "sharecode"
                    ? sharePreview()
                      ? sharePreview()!.is_modpack
                        ? "Official Modpack"
                        : "Custom Collection"
                      : "VML Token"
                    : activePlatform() === "modrinth"
                      ? ".mrpack archive"
                      : ".zip export"}
                </span>
              </div>
              <div class="setup-spec-row">
                <span class="setup-spec-k">
                  {activePlatform() === "sharecode" ? "Contents" : "Archive"}
                </span>
                <span class="setup-spec-v setup-spec-v--clip">
                  {activePlatform() === "sharecode"
                    ? sharePreview()
                      ? `${sharePreview()!.total_count} items`
                      : "Not scanned"
                    : selectedFileName() || "None selected"}
                </span>
              </div>
              <div class="setup-spec-row">
                <span class="setup-spec-k">Status</span>
                <span
                  class="setup-spec-v"
                  classList={{
                    "setup-spec-v--ok": isReadyToImport(),
                    "setup-spec-v--muted": !isReadyToImport(),
                  }}
                >
                  {isReadyToImport()
                    ? "Ready to import"
                    : activePlatform() === "sharecode"
                      ? "Awaiting scan"
                      : "Awaiting file"}
                </span>
              </div>
            </div>

            {/* Pinned Bottom Error + Actions */}
            <div class="setup-dock-footer">
              <Show when={error()}>
                <div class="imp-error-box">
                  <IconAlertTriangle />
                  <span>{error()}</span>
                </div>
              </Show>

              <div class="setup-actions">
                <button
                  type="button"
                  class="btn btn--neutral btn--lg setup-btn-cancel"
                  onClick={() => setActiveScreen("create-choose")}
                  disabled={importing()}
                >
                  Cancel
                </button>
                <Show
                  when={activePlatform() === "sharecode" && !isScanned()}
                  fallback={
                    <button
                      type="button"
                      class="btn btn--primary btn--lg create-submit-btn"
                      onClick={handleImport}
                      disabled={importing() || !isReadyToImport()}
                    >
                      <IconCheck />
                      <span>{importing() ? "Importing..." : "Import Instance"}</span>
                    </button>
                  }
                >
                  <button
                    type="button"
                    class="btn btn--primary btn--lg create-submit-btn"
                    onClick={handleScanCode}
                    disabled={scanning() || shareCodeText().trim().length === 0}
                  >
                    <IconSearch />
                    <span>{scanning() ? "Scanning..." : "Scan Code"}</span>
                  </button>
                </Show>
              </div>

              <p class="setup-hint">
                <Show
                  when={isReadyToImport()}
                  fallback={
                    activePlatform() === "sharecode"
                      ? "Paste a code and scan it to inspect its contents before importing."
                      : "Drop an archive anywhere or click the dropzone to select one."
                  }
                >
                  Unpacks into an isolated instance directory with verified downloads.
                </Show>
              </p>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
};

export default ImportInstance;
