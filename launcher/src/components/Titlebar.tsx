// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, Show, createMemo, createSignal, onMount, onCleanup } from "solid-js";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getSettings, backupToGoogleCloud, getLastCloudBackupTime } from "../ipc/commands";
import {
  account,
  activeSkinUrl,
  activeScreen,
  setActiveScreen,
  activeInstanceId,
  setActiveInstanceId,
  setInitialInstanceTab,
  activeDownloadCount,
  gameRunning,
  runningInstanceId,
  launchingInstanceId,
  instances,
  cloudConnected,
  refetchCloudStatus,
  showToast,
  currentTheme,
} from "../App";
import { getThemeDefinition } from "../lib/theme";
import PlayerHead from "./PlayerHead";
import { IconDownload } from "./Icons";

const Titlebar: Component<{ title: string }> = (props) => {
  const appWindow = getCurrentWindow();
  const [popoverOpen, setPopoverOpen] = createSignal(false);
  const [syncing, setSyncing] = createSignal(false);
  const [lastBackupLabel, setLastBackupLabel] = createSignal<string | null>(null);
  let popoverWrapRef: HTMLDivElement | undefined;

  const loadBackupLabel = async () => {
    try {
      const iso = await getLastCloudBackupTime();
      if (!iso) {
        setLastBackupLabel(null);
        return;
      }
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) {
        setLastBackupLabel(null);
        return;
      }
      const mins = Math.floor((Date.now() - d.getTime()) / 60000);
      if (mins < 1) setLastBackupLabel("Synced just now");
      else if (mins < 60) setLastBackupLabel(`Synced ${mins}m ago`);
      else if (mins < 1440) setLastBackupLabel(`Synced ${Math.floor(mins / 60)}h ago`);
      else setLastBackupLabel(`Synced ${Math.floor(mins / 1440)}d ago`);
    } catch {
      setLastBackupLabel(null);
    }
  };

  onMount(() => {
    const onDocDown = (e: MouseEvent) => {
      if (popoverOpen() && popoverWrapRef && !popoverWrapRef.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && popoverOpen()) {
        setPopoverOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      document.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("keydown", onKeyDown);
    });
  });

  const togglePopover = (e: MouseEvent) => {
    e.stopPropagation();
    const next = !popoverOpen();
    setPopoverOpen(next);
    if (next && cloudConnected()) {
      loadBackupLabel();
    }
  };

  const handleQuickSync = async (e: MouseEvent) => {
    e.stopPropagation();
    if (syncing()) return;
    if (!cloudConnected()) {
      setPopoverOpen(false);
      setActiveScreen("account");
      return;
    }
    setSyncing(true);
    try {
      await backupToGoogleCloud();
      await refetchCloudStatus();
      await loadBackupLabel();
      showToast({
        title: "Cloud Sync Complete",
        message: "Settings backed up to Google Drive.",
        type: "success",
      });
    } catch (err) {
      showToast({
        title: "Cloud Sync Failed",
        message: String(err),
        type: "error",
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleClose = (e: MouseEvent) => {
    e.stopPropagation();
    appWindow.close();
  };

  const handleMinimize = async (e: MouseEvent) => {
    e.stopPropagation();
    try {
      const settings = await getSettings();
      if (settings.close_on_launch) {
        appWindow.hide();
      } else {
        appWindow.minimize();
      }
    } catch {
      appWindow.minimize();
    }
  };

  const handleMaximize = (e: MouseEvent) => {
    e.stopPropagation();
    appWindow.toggleMaximize();
  };

  const runningTargetId = createMemo(
    () => runningInstanceId() || launchingInstanceId() || activeInstanceId()
  );

  const runningInstance = createMemo(() => {
    const id = runningTargetId();
    if (!id) return null;
    return (instances() ?? []).find((i) => i.id === id) ?? null;
  });

  const handleOpenRunningInstance = (e: MouseEvent) => {
    e.stopPropagation();
    const id = runningTargetId();
    if (!id) return;
    setActiveInstanceId(id);
    setInitialInstanceTab("content");
    setActiveScreen("mods");
  };

  return (
    <header class="titlebar" onMouseDown={() => appWindow.startDragging()}>
      <button
        type="button"
        class="tb-brand"
        onClick={() => setActiveScreen("home")}
        onMouseDown={(e) => e.stopPropagation()}
        aria-label="Go to Home"
      >
        <img
          class="tb-logo-img"
          src={getThemeDefinition(currentTheme()).logo}
          alt="Vermeil"
          draggable={false}
        />
        <span class="tb-wordmark">Vermeil</span>
      </button>

      <div class="titlebar-title">{props.title}</div>

      <div class="titlebar-right">
        <Show when={gameRunning()}>
          <button
            type="button"
            class="tb-status-tag tb-status-tag--ok tb-status-tag--btn tip-below"
            data-tip={runningInstance() ? `Open ${runningInstance()!.name}` : "Open running instance"}
            aria-label={runningInstance() ? `Open running instance ${runningInstance()!.name}` : "Open running instance"}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={handleOpenRunningInstance}
          >
            <span class="tb-dot" />
            <span>Running</span>
          </button>
        </Show>

        <button
          type="button"
          class={`tb-icon-btn tip-below tip-right ${activeScreen() === "downloads" ? "active" : ""} ${activeDownloadCount() > 0 ? "has-dl" : ""}`}
          data-tip={activeDownloadCount() > 0 ? `Downloads (${activeDownloadCount()} active)` : "Downloads & History"}
          aria-label="Downloads & History"
          onClick={() => {
            setPopoverOpen(false);
            setActiveScreen("downloads");
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <IconDownload />
          <span class="tb-dl-dot" />
        </button>

        <div class="tb-account-wrap" ref={popoverWrapRef}>
          <button
            type="button"
            class={`tb-account-btn ${popoverOpen() ? "open" : ""}`}
            onClick={togglePopover}
            onMouseDown={(e) => e.stopPropagation()}
            aria-expanded={popoverOpen()}
            aria-label="Account & Cloud Sync"
          >
            <PlayerHead
              skinUrl={activeSkinUrl()}
              name={account()?.name ?? "Guest"}
              size={20}
              class="tb-avatar"
            />
            <span class="tb-account-name">
              {account()?.name ?? (account.loading ? "Connecting..." : "Not signed in")}
            </span>
            <Show when={cloudConnected()}>
              <span class="tb-sync-dot" />
            </Show>
          </button>

          <Show when={popoverOpen()}>
            <div class="account-popover open" onMouseDown={(e) => e.stopPropagation()}>
              <div class="account-popover-head">
                <PlayerHead
                  skinUrl={activeSkinUrl()}
                  name={account()?.name ?? "Guest"}
                  size={38}
                  class="account-popover-avatar"
                />
                <div class="account-popover-id">
                  <div class="account-popover-name">
                    {account()?.name ?? "Not signed in"}
                  </div>
                  <div class="account-popover-sub">
                    {account() ? "Microsoft · Java Edition" : "Sign in to play online"}
                  </div>
                </div>
                <Show when={account()}>
                  <span class="tb-status-tag tb-status-tag--ok">Active</span>
                </Show>
              </div>

              <div class="pop-divider" />

              <div class="account-popover-sync">
                <div class="account-popover-sync-info">
                  <div class="account-popover-sync-title">Google Drive Sync</div>
                  <div class="account-popover-sync-sub">
                    {cloudConnected()
                      ? `${lastBackupLabel() ?? "Connected"} · Zero telemetry`
                      : "Not connected · Local only"}
                  </div>
                </div>
                <button
                  type="button"
                  class="btn btn--sm"
                  disabled={syncing()}
                  onClick={handleQuickSync}
                >
                  {syncing() ? "Syncing..." : cloudConnected() ? "Sync" : "Connect"}
                </button>
              </div>

              <div class="pop-divider" />

              <div class="account-popover-actions">
                <button
                  type="button"
                  class="btn btn--sm"
                  onClick={() => {
                    setPopoverOpen(false);
                    setActiveScreen("skins");
                  }}
                >
                  Skins
                </button>
                <button
                  type="button"
                  class="btn btn--sm"
                  onClick={() => {
                    setPopoverOpen(false);
                    setActiveScreen("account");
                  }}
                >
                  Manage Account
                </button>
              </div>
            </div>
          </Show>
        </div>

        <div class="tb-sep" />

        <div class="win-ctrls" onMouseDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            class="win-ctrl win-ctrl--min tip-below tip-right"
            data-tip="Minimize"
            aria-label="Minimize"
            onClick={handleMinimize}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round">
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
          <button
            type="button"
            class="win-ctrl win-ctrl--max tip-below tip-right"
            data-tip="Maximize"
            aria-label="Maximize"
            onClick={handleMaximize}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linejoin="round">
              <rect x="5" y="5" width="14" height="14" rx="2" />
            </svg>
          </button>
          <button
            type="button"
            class="win-ctrl win-ctrl--close tip-below tip-right"
            data-tip="Close"
            aria-label="Close"
            onClick={handleClose}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round">
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </button>
        </div>
      </div>
    </header>
  );
};

export default Titlebar;
