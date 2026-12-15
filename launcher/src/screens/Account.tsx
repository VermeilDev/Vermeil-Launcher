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
  gameRunning,
} from "../App";
import {
  startMsLogin,
  getAllAccounts,
  setActiveAccount,
  removeAccount,
  getAccountSkin,
  getSettings,
  getRunningSession,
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
  IconChevronLeft,
  IconChevronRight,
  IconSearch,
} from "../components/Icons";
import type { MinecraftProfile } from "../ipc/commands";
import { formatPlaytime } from "../lib/format";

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

const Account: Component = () => {
  const [loggingIn, setLoggingIn] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [refreshingProfile, setRefreshingProfile] = createSignal(false);
  const [accounts, { refetch: refetchAccounts }] = createResource(getAllAccounts);
  const [lastBackup, { refetch: refetchBackupTime }] = createResource(getLastCloudBackupTime);
  const [settings, { refetch: refetchSettings }] = createResource(getSettings);
  const [cloudBusy, setCloudBusy] = createSignal(false);
  const [lookTarget, setLookTarget] = createSignal<CharacterLookTarget>("idle");
  const [weekOffset, setWeekOffset] = createSignal(0); // 0 = current Mon-Sun week, -1 = last week, etc.
  const [liveSessionSecs, setLiveSessionSecs] = createSignal(0);
  const [liveSessionName, setLiveSessionName] = createSignal<string | null>(null);
  const [profileQuery, setProfileQuery] = createSignal("");

  // Pin active account first and apply inline filter when 6+ accounts are saved
  const visibleAccounts = createMemo(() => {
    const list = [...(accounts() ?? [])];
    list.sort((a, b) => (a.active === b.active ? 0 : a.active ? -1 : 1));
    const q = profileQuery().trim().toLowerCase();
    if (!q || list.length < 6) return list;
    return list.filter((acc) => acc.name.toLowerCase().includes(q));
  });

  // Poll active running session elapsed time while on Account screen so Today's bar & totals reflect live gameplay
  createEffect(() => {
    if (!gameRunning()) {
      setLiveSessionSecs(0);
      setLiveSessionName(null);
      return;
    }
    let cancelled = false;
    let startedUnix = 0;
    const syncLive = async () => {
      try {
        const sess = await getRunningSession();
        if (cancelled || !sess) return;
        startedUnix = sess.started_at_unix;
        setLiveSessionName(sess.instance_name);
        const nowUnix = Math.floor(Date.now() / 1000);
        setLiveSessionSecs(Math.max(0, nowUnix - startedUnix));
      } catch {}
    };
    syncLive();
    const timer = setInterval(() => {
      if (startedUnix > 0) {
        const nowUnix = Math.floor(Date.now() / 1000);
        setLiveSessionSecs(Math.max(0, nowUnix - startedUnix));
      } else {
        syncLive();
      }
    }, 5000);
    onCleanup(() => {
      cancelled = true;
      clearInterval(timer);
    });
  });

  const totalPlaytimeSeconds = createMemo(() => {
    const list = instances() ?? [];
    const instSecs = list.reduce((acc, i) => acc + (i.total_play_seconds || 0), 0);
    const globalSecs = settings()?.lifetime_play_seconds ?? 0;
    return Math.max(instSecs, globalSecs) + liveSessionSecs();
  });

  const totalPlaytime = createMemo(() => formatPlaytime(totalPlaytimeSeconds()));

  const formatCompactBarVal = (secs: number): string => {
    if (secs <= 0) return "";
    if (secs < 60) return `${secs}s`;
    const mins = Math.round(secs / 60);
    if (mins < 60) return `${mins}m`;
    const hrs = secs / 3600;
    return hrs >= 10 ? `${Math.round(hrs)}h` : `${hrs.toFixed(1).replace(/\.0$/, "")}h`;
  };

  const formatLocalDateKey = (d: Date): string => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };

  const formatRelativeTime = (iso: string | null | undefined): string => {
    if (!iso) return "Never";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "Never";
    const diffMs = Math.max(0, Date.now() - d.getTime());
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "Just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days === 1) return "Yesterday";
    if (days < 7) return `${days}d ago`;
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };

  const lastPlayedInfo = createMemo(() => {
    if (gameRunning() && liveSessionName()) {
      return { when: "Playing now", instanceName: liveSessionName() };
    }
    const list = instances() ?? [];
    let bestInst: { name: string; ts: number; iso: string } | null = null;
    for (const inst of list) {
      if (!inst.last_played) continue;
      const ts = new Date(inst.last_played).getTime();
      if (!Number.isNaN(ts) && (!bestInst || ts > bestInst.ts)) {
        bestInst = { name: inst.name, ts, iso: inst.last_played };
      }
    }
    const globalIso = settings()?.last_active_at ?? null;
    const globalTs = globalIso ? new Date(globalIso).getTime() : Number.NaN;
    if (!Number.isNaN(globalTs) && (!bestInst || globalTs > bestInst.ts)) {
      return { when: formatRelativeTime(globalIso), instanceName: bestInst?.name ?? null };
    }
    if (bestInst) {
      return { when: formatRelativeTime(bestInst.iso), instanceName: bestInst.name };
    }
    return { when: "No sessions yet", instanceName: null };
  });

  const mostPlayedInfo = createMemo(() => {
    const list = instances() ?? [];
    let top: { name: string; secs: number } | null = null;
    for (const inst of list) {
      const s = inst.total_play_seconds || 0;
      if (s > 0 && (!top || s > top.secs)) {
        top = { name: inst.name, secs: s };
      }
    }
    return top;
  });

  const weeklyActivity = createMemo(() => {
    const dailyMap = settings()?.daily_play_seconds ?? {};
    const list = instances() ?? [];
    // Exact lower-bound fallback for instances created and last played on the exact same calendar day
    const sameDayFloor: Record<string, number> = {};
    for (const inst of list) {
      if (!inst.created_at || !inst.last_played || !inst.total_play_seconds) continue;
      const cDate = new Date(inst.created_at);
      const lDate = new Date(inst.last_played);
      if (Number.isNaN(cDate.getTime()) || Number.isNaN(lDate.getTime())) continue;
      const cKey = formatLocalDateKey(cDate);
      const lKey = formatLocalDateKey(lDate);
      if (cKey === lKey) {
        sameDayFloor[cKey] = (sameDayFloor[cKey] ?? 0) + inst.total_play_seconds;
      }
    }

    const now = new Date();
    const todayKey = formatLocalDateKey(now);
    const dayOfWeek = (now.getDay() + 6) % 7; // Mon=0 .. Sun=6
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayOfWeek + weekOffset() * 7);
    const labels = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

    const days = labels.map((label, idx) => {
      const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + idx);
      const key = formatLocalDateKey(d);
      const recorded = Math.max(dailyMap[key] ?? 0, sameDayFloor[key] ?? 0);
      const seconds = recorded + (key === todayKey ? liveSessionSecs() : 0);
      const dateLabel = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      return {
        label,
        dayNum: d.getDate(),
        key,
        dateLabel,
        seconds,
        shortVal: formatCompactBarVal(seconds),
        isToday: key === todayKey,
        isFuture: key > todayKey,
      };
    });

    const weekTotal = days.reduce((sum, d) => sum + d.seconds, 0);
    const peakSecs = days.reduce((m, d) => Math.max(m, d.seconds), 0);
    // Clean rounded scale ceiling (minimum 1h = 3600s, rounded up to nice 30m/1h steps)
    const rawTarget = Math.max(3600, peakSecs);
    const step = rawTarget <= 7200 ? 1800 : 3600;
    const scaleMax = Math.ceil(rawTarget / step) * step;
    const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
    const rangeLabel =
      weekOffset() === 0
        ? "This Week"
        : weekOffset() === -1
        ? "Last Week"
        : `${monday.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${sunday.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;

    return {
      days,
      weekTotal,
      peakSecs,
      scaleMax,
      rangeLabel,
      topScaleLabel: formatCompactBarVal(scaleMax),
      midScaleLabel: formatCompactBarVal(Math.round(scaleMax / 2)),
    };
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
    let unlistenExit: (() => void) | undefined;
    listen("cloud-settings-synced", async () => {
      await refetchBackupTime();
      await refetchCloudStatus();
      await refetchSettings();
    }).then((unlisten) => {
      unlistenSync = unlisten;
    });
    listen("game-exited", () => {
      refetchSettings();
    }).then((unlisten) => {
      unlistenExit = unlisten;
    });

    onCleanup(() => {
      unlistenSync?.();
      unlistenExit?.();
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

          {/* Section 1: Saved Profiles (Unified Obsidian Panel + Bounded Multi-Account Overflow) */}
          <section
            class="acct-panel acct-profiles-panel"
            onMouseEnter={() => setLookTarget("top-right")}
          >
            <div class="acct-panel-head">
              <div class="acct-panel-title">
                <IconUser />
                <span>Saved Profiles</span>
                <span class="acct-count-pill">{(accounts() ?? []).length}</span>
              </div>

              <div class="acct-panel-head-right">
                <Show when={(accounts() ?? []).length >= 6}>
                  <label class="acct-profile-search">
                    <IconSearch />
                    <input
                      type="text"
                      value={profileQuery()}
                      onInput={(e) => setProfileQuery(e.currentTarget.value)}
                      placeholder="Filter profiles…"
                      aria-label="Filter saved profiles"
                    />
                  </label>
                </Show>

                <button
                  type="button"
                  class="btn btn--sm"
                  onClick={handleLogin}
                  disabled={loggingIn()}
                >
                  <IconPlus />
                  <span>{loggingIn() ? "Signing in…" : "Add Account"}</span>
                </button>
              </div>
            </div>

            <Show
              when={(accounts() ?? []).length > 0}
              fallback={
                <div class="acct-profiles-empty">
                  <span>No Microsoft accounts linked yet.</span>
                  <button
                    type="button"
                    class="btn btn--primary btn--sm"
                    onClick={handleLogin}
                    disabled={loggingIn()}
                  >
                    <IconMicrosoft />
                    <span>{loggingIn() ? "Signing in…" : "Sign in with Microsoft"}</span>
                  </button>
                </div>
              }
            >
              <div class="acct-profiles-scroll">
                <Show
                  when={visibleAccounts().length > 0}
                  fallback={
                    <div class="acct-profiles-empty">
                      <span>No profiles matching “{profileQuery().trim()}”.</span>
                    </div>
                  }
                >
                  <div
                    class={`acct-profiles-grid ${visibleAccounts().length === 1 ? "is-single" : ""}`}
                  >
                    <For each={visibleAccounts()}>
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
                                {isAccountExpired(acc)
                                  ? "Session expired · Re-sign in"
                                  : "Microsoft · Java Edition"}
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
                              <span class="acct-badge acct-badge--warn tip-left" data-tip="Session expired">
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
                              class="acct-remove-btn tip-left"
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
                  </div>
                </Show>
              </div>
            </Show>
          </section>

          {/* Section 2: Playtime Activity (Single-Surface 2-Column Split: Telemetry Left | Tight Mon-Sun Histogram Right) */}
          <section
            class="acct-panel acct-activity-panel"
            onMouseEnter={() => setLookTarget("mid-right")}
          >
            <div class="acct-panel-head">
              <div class="acct-panel-title">
                <IconClock />
                <span>Playtime Activity</span>
                <Show when={gameRunning()}>
                  <span class="acct-badge acct-badge--ok">
                    <span class="acct-badge-dot" />
                    In Game
                  </span>
                </Show>
              </div>
              <div class="acct-week-nav">
                <button
                  type="button"
                  class="acct-week-btn tip-below"
                  data-tip="Previous week"
                  aria-label="Previous week"
                  disabled={weekOffset() <= -7}
                  onClick={() => setWeekOffset((w) => Math.max(-7, w - 1))}
                >
                  <IconChevronLeft />
                </button>
                <button
                  type="button"
                  class={`acct-week-label ${weekOffset() !== 0 ? "is-clickable tip-below" : ""}`}
                  data-tip={weekOffset() !== 0 ? "Jump to this week" : undefined}
                  disabled={weekOffset() === 0}
                  onClick={() => setWeekOffset(0)}
                >
                  {weeklyActivity().rangeLabel}
                </button>
                <button
                  type="button"
                  class="acct-week-btn tip-below"
                  data-tip="Next week"
                  aria-label="Next week"
                  disabled={weekOffset() >= 0}
                  onClick={() => setWeekOffset((w) => Math.min(0, w + 1))}
                >
                  <IconChevronRight />
                </button>
              </div>
            </div>

            <div class="acct-activity-body">
              {/* Left Column: Hero Weekly Total + Clean Hairline Ledger */}
              <div class="acct-activity-summary">
                <div class="acct-hero-stat">
                  <span class="acct-stat-k">
                    {weekOffset() === 0 ? "This Week" : "Selected Week"}
                  </span>
                  <div class="acct-hero-val-row">
                    <strong class="acct-hero-val">{formatPlaytime(weeklyActivity().weekTotal)}</strong>
                    <span class="acct-hero-lifetime">{totalPlaytime()} total</span>
                  </div>
                </div>

                <div class="acct-meta-rows">
                  <div class="acct-meta-row">
                    <span class="acct-meta-k">Last played</span>
                    <div class="acct-meta-v-wrap">
                      <strong class="acct-meta-v">{lastPlayedInfo().when}</strong>
                      <Show when={lastPlayedInfo().instanceName}>
                        {(name) => <span class="acct-meta-sub">{name()}</span>}
                      </Show>
                    </div>
                  </div>
                  <div class="acct-meta-row">
                    <span class="acct-meta-k">Most played</span>
                    <div class="acct-meta-v-wrap">
                      <strong class="acct-meta-v">
                        {mostPlayedInfo() ? mostPlayedInfo()!.name : "—"}
                      </strong>
                      <Show when={mostPlayedInfo()}>
                        {(top) => <span class="acct-meta-sub">{formatPlaytime(top().secs)}</span>}
                      </Show>
                    </div>
                  </div>
                </div>
              </div>

              {/* Right Column: Tight, Proportionate Mon-Sun Histogram */}
              <div class="acct-chart-pane" aria-label="Weekly playtime bar chart Monday to Sunday">
                <div class="acct-chart-y">
                  <span>{weeklyActivity().topScaleLabel}</span>
                  <span>{weeklyActivity().midScaleLabel}</span>
                  <span>0m</span>
                </div>
                <div class="acct-chart-stage">
                  <div class="acct-chart-plot">
                    <div class="acct-chart-line acct-chart-line--top" />
                    <div class="acct-chart-line acct-chart-line--mid" />
                    <div class="acct-chart-line acct-chart-line--base" />
                    <div class="acct-chart-cols">
                      <For each={weeklyActivity().days}>
                        {(d) => {
                          const pct = () =>
                            d.seconds > 0
                              ? Math.max(7, Math.min(100, Math.round((d.seconds / weeklyActivity().scaleMax) * 100)))
                              : 0;
                          const tip = () =>
                            d.seconds > 0
                              ? `${d.label}, ${d.dateLabel} · ${formatPlaytime(d.seconds)}`
                              : `${d.label}, ${d.dateLabel} · No playtime`;
                          return (
                            <div
                              class={`acct-bar-col ${d.isToday ? "is-today" : ""} ${d.isFuture ? "is-future" : ""} ${d.seconds > 0 ? "has-val" : ""}`}
                              data-tip={tip()}
                            >
                              <div class="acct-bar-slot">
                                <div
                                  class={`acct-bar-fill ${d.seconds > 0 ? "has-val" : ""}`}
                                  style={{ height: d.seconds > 0 ? `${pct()}%` : "2px" }}
                                >
                                  <Show when={d.seconds > 0}>
                                    <span class="acct-bar-val">{d.shortVal}</span>
                                  </Show>
                                </div>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                  <div class="acct-chart-x">
                    <For each={weeklyActivity().days}>
                      {(d) => (
                        <div class={`acct-x-label ${d.isToday ? "is-today" : ""}`}>
                          <span class="acct-x-day">{d.label}</span>
                          <span class="acct-x-num">{d.dayNum}</span>
                        </div>
                      )}
                    </For>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* Section 3: Google Cloud Sync */}
          <section
            class="acct-panel acct-cloud-panel"
            onMouseEnter={() => setLookTarget("bottom-right")}
          >
            <div class="acct-panel-head">
              <div class="acct-panel-title">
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

            <div class="acct-cloud-body">
              <div class="acct-cloud-info">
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
            </div>
          </section>

          {/* Quiet Security Footnote */}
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
