// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createResource, createEffect, createMemo, onMount, onCleanup, Show, For } from "solid-js";
import { listen } from "@tauri-apps/api/event";
import {
  account,
  activeSkinUrl,
  refetchAccount,
  showToast,
  cloudConnected,
  refetchCloudStatus,
  refreshPinnedInstanceIds,
  refreshActiveSkin,
  setActiveScreen,
  instances,
} from "../App";
import {
  startMsLogin,
  getAllAccounts,
  setActiveAccount,
  removeAccount,
  getAccountSkin,
  getSettings,
  connectGoogleCloud,
  cancelGoogleCloud,
  disconnectGoogleCloud,
  signOutGoogleCloud,
  backupToGoogleCloud,
  getLastCloudBackupTime,
} from "../ipc/commands";
import PlayerHead from "../components/PlayerHead";
import CharacterStage, { type CharacterLookTarget } from "../components/CharacterStage";
import {
  IconX,
  IconTrash,
  IconPlus,
  IconUser,
  IconAlertTriangle,
  IconGoogleCloud,
  IconRefresh,
  IconShirt,
  IconClipboard,
  IconClock,
  IconMicrosoft,
} from "../components/Icons";
import type { MinecraftProfile } from "../ipc/commands";

/**
 * Cache of skin data URLs per account ID, keyed by Microsoft account UUID.
 * Lives at module scope so re-renders don't blow it away.
 */
const [skinCache, setSkinCache] = createSignal<Record<string, string>>({});

/** Force-refresh a specific account's cached skin, e.g. after a skin upload. */
export function invalidateAccountSkin(accountId: string) {
  setSkinCache((prev) => {
    const next = { ...prev };
    delete next[accountId];
    return next;
  });
}

function formatPlaytime(seconds: number): string {
  if (!seconds || seconds <= 0) return "0m";
  if (seconds < 60) return "< 1m";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

const Account: Component = () => {
  const [loggingIn, setLoggingIn] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [refreshingProfile, setRefreshingProfile] = createSignal(false);
  const [accounts, { refetch: refetchAccounts }] = createResource(getAllAccounts);
  const [lastBackup, { refetch: refetchBackupTime }] = createResource(getLastCloudBackupTime);
  const [settings] = createResource(getSettings);
  const [cloudBusy, setCloudBusy] = createSignal(false);
  const [lookTarget, setLookTarget] = createSignal<CharacterLookTarget>("idle");

  const totalPlaytime = createMemo(() => {
    const list = instances() ?? [];
    const instSecs = list.reduce((acc, i) => acc + (i.total_play_seconds || 0), 0);
    const globalSecs = settings()?.lifetime_play_seconds ?? 0;
    return formatPlaytime(Math.max(instSecs, globalSecs));
  });

  const formatBackupDate = (iso: string | null | undefined): string => {
    if (!iso) return "No cloud backup found yet";
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      return d.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return iso;
    }
  };

  const handleConnectGoogle = async () => {
    if (cloudBusy()) return;
    setCloudBusy(true);
    showToast({
      title: "Authorizing with Google",
      message: "Check your browser to approve Google Cloud access...",
      type: "info",
    });
    try {
      const summary = await connectGoogleCloud();
      await refetchCloudStatus();
      await refetchBackupTime();
      await refreshPinnedInstanceIds();
      if (summary.restored) {
        await refetchAccount();
        await refetchAccounts();
      }
      showToast({
        title: summary.restored ? "Settings Restored from Cloud" : "Google Cloud Connected",
        message: summary.details,
        type: "success",
      });
    } catch (e: any) {
      const msg = typeof e === "string" ? e : e?.message || "Google Cloud sign-in failed";
      if (!msg.toLowerCase().includes("cancel")) {
        showToast({
          title: "Connection Failed",
          message: msg,
          type: "error",
        });
      } else {
        showToast({
          title: "Sign-In Cancelled",
          message: "Google authorization was cancelled.",
          type: "info",
        });
      }
    } finally {
      setCloudBusy(false);
    }
  };

  const handleCancelGoogle = async () => {
    try {
      await cancelGoogleCloud();
    } catch {}
    setCloudBusy(false);
  };

  onMount(() => {
    let unlistenSync: (() => void) | undefined;
    listen("cloud-settings-synced", async () => {
      await refetchBackupTime();
      await refetchCloudStatus();
    }).then((unlisten) => {
      unlistenSync = unlisten;
    });

    onCleanup(() => {
      unlistenSync?.();
    });
  });

  onCleanup(() => {
    if (cloudBusy()) {
      cancelGoogleCloud().catch(() => {});
    }
  });

  const handleSyncCloudNow = async () => {
    if (cloudBusy()) return;
    setCloudBusy(true);
    try {
      await backupToGoogleCloud();
      await refetchCloudStatus();
      await refetchBackupTime();
      showToast({
        title: "Backup Complete",
        message: "Preferences synchronized to Google Drive.",
        type: "success",
      });
    } catch (e: any) {
      showToast({
        title: "Backup Failed",
        message: String(e),
        type: "error",
      });
    } finally {
      setCloudBusy(false);
    }
  };

  const handleDisconnectGoogle = async () => {
    if (cloudBusy()) return;
    setCloudBusy(true);
    try {
      await disconnectGoogleCloud();
      await refetchCloudStatus();
      await refetchBackupTime();
      showToast({
        title: "Unlinked & Disconnected",
        message: "Google authorization revoked from Google account and local tokens removed.",
        type: "info",
      });
    } catch (e: any) {
      showToast({
        title: "Disconnect Error",
        message: String(e),
        type: "error",
      });
    } finally {
      setCloudBusy(false);
    }
  };

  const handleSignOutGoogle = async () => {
    if (cloudBusy()) return;
    setCloudBusy(true);
    try {
      await signOutGoogleCloud();
      await refetchCloudStatus();
      await refetchBackupTime();
      showToast({
        title: "Signed Out",
        message: "Signed out of Google Cloud. Local access & refresh tokens removed.",
        type: "info",
      });
    } catch (e: any) {
      showToast({
        title: "Sign-Out Error",
        message: String(e),
        type: "error",
      });
    } finally {
      setCloudBusy(false);
    }
  };

  const handleRefreshProfile = async () => {
    if (refreshingProfile()) return;
    setRefreshingProfile(true);
    try {
      await refetchAccount();
      await refetchAccounts();
      await refreshActiveSkin();
      const a = account();
      if (a) {
        invalidateAccountSkin(a.id);
      }
      showToast({
        title: "Profile Refreshed",
        message: "Mojang profile and skin cache refreshed.",
        type: "success",
      });
    } catch (e: any) {
      showToast({
        title: "Refresh Error",
        message: String(e),
        type: "error",
      });
    } finally {
      setRefreshingProfile(false);
    }
  };

  const copyUuid = (uuid: string) => {
    navigator.clipboard.writeText(uuid);
    showToast({
      title: "UUID Copied",
      message: "Player UUID copied to clipboard.",
      type: "info",
    });
  };

  // Cache skins for each account in the list
  createEffect(() => {
    const list = accounts();
    if (!list) return;
    for (const acc of list) {
      if (skinCache()[acc.id]) continue;
      getAccountSkin(acc.id)
        .then((url) => {
          if (url) {
            setSkinCache((prev) => ({ ...prev, [acc.id]: url }));
          }
        })
        .catch(() => {});
    }
  });

  // Mirror active skin into cache
  createEffect(() => {
    const activeUrl = activeSkinUrl();
    const a = account();
    if (activeUrl && a) {
      setSkinCache((prev) => ({ ...prev, [a.id]: activeUrl }));
    }
  });

  const handleLogin = async () => {
    setLoggingIn(true);
    setError(null);
    try {
      await startMsLogin();
      await refetchAccount();
      await refetchAccounts();
    } catch (e: any) {
      const msg = typeof e === "string" ? e : e.message || "Login failed";
      if (msg !== "Login cancelled") {
        setError(msg);
      }
    } finally {
      setLoggingIn(false);
    }
  };

  const handleSwitch = async (id: string) => {
    await setActiveAccount(id);
    await refetchAccount();
    await refetchAccounts();
  };

  const handleRemove = async (id: string) => {
    await removeAccount(id);
    await refetchAccount();
    await refetchAccounts();
    setSkinCache((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const skinFor = (acc: MinecraftProfile): string | null => {
    return skinCache()[acc.id] ?? null;
  };

  const isAccountExpired = (acc: MinecraftProfile): boolean => {
    const a = account();
    if (a && a.id === acc.id && a.needs_reauth) return true;
    return !!acc.needs_reauth;
  };

  return (
    <div class="screen-enter account-screen acct-split">
      {/* ═══ LEFT STAGE: Full-Height Proportional 3D Showcase ═══ */}
      <aside class="acct-stage">
        <div class="acct-stage-inner">
          <Show
            when={account()}
            fallback={
              <div class="acct-empty-stage">
                <div class="acct-empty-icon">
                  <IconUser />
                </div>
                <div class="acct-empty-title">No Active Account</div>
                <p class="acct-empty-desc">
                  Sign in with an official Microsoft account to authenticate and play Minecraft: Java Edition.
                </p>
                <button
                  type="button"
                  class="btn btn--primary"
                  onClick={handleLogin}
                  disabled={loggingIn()}
                >
                  <IconMicrosoft />
                  <span>{loggingIn() ? "Signing in…" : "Sign in with Microsoft"}</span>
                </button>
              </div>
            }
          >
            {(activeAcc) => (
              <>
                <div class="acct-char-wrap">
                  <CharacterStage
                    skinUrl={activeSkinUrl()}
                    baseYaw={0.26}
                    lookTarget={lookTarget()}
                  />
                </div>

                <div class="acct-stage-meta">
                  <div class="acct-stage-name">{activeAcc().name}</div>
                  <button
                    type="button"
                    class="acct-uuid-chip tip-below"
                    data-tip="Copy UUID"
                    onClick={() => copyUuid(activeAcc().id)}
                  >
                    <span>{activeAcc().id}</span>
                    <IconClipboard />
                  </button>
                </div>

                <div class="acct-stage-actions">
                  <button
                    type="button"
                    class="btn btn--primary btn--sm"
                    onClick={() => setActiveScreen("skins")}
                  >
                    <IconShirt />
                    <span>Customize Skin</span>
                  </button>
                  <button
                    type="button"
                    class="btn btn--sm btn--icon tip-below"
                    data-tip="Refresh profile"
                    aria-label="Refresh profile"
                    onClick={handleRefreshProfile}
                    disabled={refreshingProfile()}
                  >
                    <span class={refreshingProfile() ? "icon-spin" : ""} style="display: inline-flex;">
                      <IconRefresh />
                    </span>
                  </button>
                </div>
              </>
            )}
          </Show>
        </div>
      </aside>

      {/* ═══ RIGHT DECK: Saved Profiles, Google Cloud Sync & Security Strip ═══ */}
      <div class="acct-deck" onMouseLeave={() => setLookTarget("idle")}>
        <div class="acct-deck-inner">
          {/* Error alert banner */}
          <Show when={error()}>
            <div class="account-error-banner">
              <IconAlertTriangle />
              <div class="account-error-msg">{error()}</div>
              <button
                type="button"
                class="account-error-dismiss tip-right"
                onClick={() => setError(null)}
                data-tip="Dismiss"
                aria-label="Dismiss error"
              >
                <IconX />
              </button>
            </div>
          </Show>

          {/* Section 1: Saved Profiles */}
          <section
            class="acct-section"
            onMouseEnter={() => setLookTarget("top-right")}
          >
            <div class="acct-section-head">
              <span class="acct-section-title">
                Saved Profiles · {(accounts() ?? []).length}
              </span>
              <span class="acct-pill">
                <IconMicrosoft />
                <span>Microsoft OAuth</span>
              </span>
            </div>

            <div class="acct-profiles-grid">
              <For each={accounts() ?? []}>
                {(acc: MinecraftProfile) => (
                  <div
                    class={`acct-profile-card ${acc.active ? "active" : ""}`}
                    onClick={() => !acc.active && handleSwitch(acc.id)}
                  >
                    <div class="acct-profile-left">
                      <div class="acct-profile-avatar">
                        <PlayerHead skinUrl={skinFor(acc)} name={acc.name} size={32} />
                      </div>
                      <div class="acct-profile-text">
                        <div class="acct-profile-name">{acc.name}</div>
                        <div class="acct-profile-sub">
                          {acc.active ? `Active · ${totalPlaytime()}` : "Microsoft Account"}
                        </div>
                      </div>
                    </div>

                    <div class="acct-profile-right">
                      <Show
                        when={isAccountExpired(acc)}
                        fallback={
                          <Show when={acc.active}>
                            <span class="acct-badge">Active</span>
                          </Show>
                        }
                      >
                        <span class="acct-badge acct-badge--warn tip-below tip-right" data-tip="Session expired">
                          Expired
                        </span>
                      </Show>

                      <Show when={!acc.active}>
                        <button
                          type="button"
                          class="btn btn--sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSwitch(acc.id);
                          }}
                        >
                          Switch
                        </button>
                      </Show>

                      <button
                        type="button"
                        class="acct-remove-btn tip-below tip-right"
                        data-tip={`Remove ${acc.name}`}
                        aria-label={`Remove ${acc.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemove(acc.id);
                        }}
                      >
                        <IconTrash />
                      </button>
                    </div>
                  </div>
                )}
              </For>

              <button
                type="button"
                class="acct-add-card"
                onClick={handleLogin}
                disabled={loggingIn()}
              >
                <IconPlus />
                <span>{loggingIn() ? "Signing in via browser…" : "Add Microsoft Account"}</span>
              </button>
            </div>
          </section>

          {/* Section 2: Google Cloud Sync */}
          <section
            class="acct-cloud-panel"
            onMouseEnter={() => setLookTarget("bottom-right")}
          >
            <div class="acct-cloud-head">
              <div class="acct-cloud-title">
                <IconGoogleCloud />
                <span>Google Cloud Sync</span>
              </div>
              <Show
                when={cloudConnected()}
                fallback={<span class="acct-badge acct-badge--muted">Off</span>}
              >
                <span class="acct-badge acct-badge--ok">
                  <span class="acct-badge-dot" />
                  Synced
                </span>
              </Show>
            </div>

            <p class="acct-cloud-desc">
              Sandboxed Drive AppData backup for themes, keybinds, and monotonic playtime—zero telemetry servers.
            </p>

            <div class="acct-cloud-time">
              <IconClock />
              <span>
                {cloudConnected()
                  ? `Last backup: ${lastBackup() ? formatBackupDate(lastBackup()!) : "Pending first sync"}`
                  : "Not connected"}
              </span>
            </div>

            <div class="acct-cloud-actions">
              <Show
                when={cloudConnected()}
                fallback={
                  <Show
                    when={cloudBusy()}
                    fallback={
                      <button
                        type="button"
                        class="btn btn--primary btn--sm"
                        onClick={handleConnectGoogle}
                      >
                        <IconGoogleCloud />
                        <span>Connect Google Drive</span>
                      </button>
                    }
                  >
                    <button
                      type="button"
                      class="btn btn--sm"
                      onClick={handleCancelGoogle}
                    >
                      Cancel Authorization
                    </button>
                  </Show>
                }
              >
                <Show
                  when={cloudBusy()}
                  fallback={
                    <>
                      <button
                        type="button"
                        class="btn btn--sm"
                        onClick={handleSyncCloudNow}
                      >
                        <IconRefresh />
                        <span>Sync Now</span>
                      </button>
                      <button
                        type="button"
                        class="btn btn--sm tip-below"
                        onClick={handleSignOutGoogle}
                        data-tip="Sign out locally"
                      >
                        Sign Out
                      </button>
                      <button
                        type="button"
                        class="btn btn--danger btn--sm tip-below tip-right"
                        onClick={handleDisconnectGoogle}
                        data-tip="Revoke & unlink Google account"
                      >
                        Disconnect
                      </button>
                    </>
                  }
                >
                  <button type="button" class="btn btn--sm" disabled>
                    <span class="icon-spin" style="display: inline-flex;">
                      <IconRefresh />
                    </span>
                    <span>Working…</span>
                  </button>
                  <button
                    type="button"
                    class="btn btn--sm"
                    onClick={handleCancelGoogle}
                  >
                    Cancel
                  </button>
                </Show>
              </Show>
            </div>
          </section>

          {/* Quiet Security Trust Strip */}
          <div class="acct-trust-strip">
            <span class="acct-trust-item">
              <span class="acct-trust-dot" />
              Official OAuth 2.0 PKCE
            </span>
            <span class="acct-trust-item">
              <span class="acct-trust-dot" />
              OS DPAPI / Keyring Encrypted
            </span>
            <span class="acct-trust-item">
              <span class="acct-trust-dot" />
              Zero Telemetry
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Account;
