// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, createSignal, createEffect, Show, For, onCleanup } from "solid-js";
import { instances, showToast } from "../App";
import {
  quickServers,
  setQuickServers,
  serverPings,
  setServerPings,
  formatServerVersion,
  refreshServerPing,
  selectedHeroKey,
  setSelectedHeroKey,
} from "../screens/Home";
import { saveQuickServer, removeQuickServer, QuickServerEntry } from "../ipc/commands";
import { IconServer, IconTrash2 } from "../components/Icons";
import { loaderLabel } from "../lib/loader";
import Dropdown from "../components/Dropdown";

export interface OpenServerModalOptions {
  focusAddress?: string;
  focusAddInput?: boolean;
}

const [open, setOpen] = createSignal(false);
const [focusedAddress, setFocusedAddress] = createSignal<string | null>(null);
const [focusInputNonce, setFocusInputNonce] = createSignal(0);

export const serverRoutingModalOpen = open;

export function openServerRoutingModal(opts?: OpenServerModalOptions) {
  setFocusedAddress(opts?.focusAddress ?? null);
  setOpen(true);
  if (opts?.focusAddInput) {
    setFocusInputNonce((n) => n + 1);
  }
}

export function closeServerRoutingModal() {
  setOpen(false);
  setFocusedAddress(null);
}

const ServerRoutingModal: Component = () => {
  const [newAddress, setNewAddress] = createSignal("");
  const [newName, setNewName] = createSignal("");
  const [newInstanceId, setNewInstanceId] = createSignal("");
  let addressInputRef: HTMLInputElement | undefined;

  const allInstances = () => instances() ?? [];
  const isAtServerLimit = () => quickServers().length >= 6;

  // Close modal on Escape
  createEffect(() => {
    if (!open()) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        closeServerRoutingModal();
      }
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => window.removeEventListener("keydown", onKey, true));
  });

  // Focus the IP input when explicitly opened for adding a server
  createEffect(() => {
    if (!open()) return;
    const nonce = focusInputNonce();
    if (nonce > 0) {
      setTimeout(() => addressInputRef?.focus(), 40);
    }
  });

  const instanceOptions = () => [
    { value: "", label: "Ask before launch" },
    ...allInstances().map((inst) => ({
      value: inst.id,
      label: inst.name,
      badge: `${loaderLabel(inst.loader.type)} ${inst.game_version}`,
    })),
  ];

  const handleAddServer = async () => {
    const addr = newAddress().trim();
    if (!addr) return;
    if (isAtServerLimit()) {
      showToast({
        title: "Server Limit Reached",
        message: "You can pin up to 6 servers in Quick Join. Remove one to add another.",
        type: "warning",
      });
      return;
    }
    const isSafe = addr.length <= 253 && /^[a-zA-Z0-9.-]+(:[0-9]{1,5})?$/.test(addr);
    if (!isSafe) {
      showToast({
        title: "Invalid Server Address",
        message: "Enter a valid hostname or IP address (e.g. mc.hypixel.net).",
        type: "warning",
      });
      return;
    }

    const displayName = newName().trim() || addr;
    const linkedId = newInstanceId().trim() || null;

    const newEntry: QuickServerEntry = {
      name: displayName,
      address: addr,
      linked_instance_id: linkedId,
    };

    try {
      const updated = await saveQuickServer(newEntry);
      setQuickServers(updated);
      setNewAddress("");
      setNewName("");
      setFocusedAddress(addr);
      setSelectedHeroKey(`s:${addr}`);
      showToast({
        title: "Server Added",
        message: linkedId
          ? `Pinned ${displayName} with automatic instance routing.`
          : `Pinned ${displayName} to Quick Join.`,
        type: "success",
      });
      refreshServerPing(addr);
    } catch (err) {
      console.error("Failed to save quick server:", err);
      showToast({ title: "Failed to Add Server", message: String(err), type: "error" });
    }
  };

  const handleSetInstance = async (server: QuickServerEntry, newInstId: string | null) => {
    const updated: QuickServerEntry = {
      ...server,
      linked_instance_id: newInstId || null,
    };
    try {
      await saveQuickServer(updated);
      setQuickServers((prev) => prev.map((s) => (s.address === server.address ? updated : s)));
      showToast({
        title: "Routing Updated",
        message: newInstId
          ? `Linked ${server.name} to launch automatically.`
          : `Set ${server.name} to ask for an instance on each join.`,
        type: "success",
      });
    } catch (err) {
      console.error("Failed to update server routing:", err);
      showToast({ title: "Save Failed", message: String(err), type: "error" });
    }
  };

  const handleRemove = async (address: string) => {
    try {
      const updated = await removeQuickServer(address);
      setQuickServers(updated);
      setServerPings((prev) => {
        const next = { ...prev };
        delete next[address];
        return next;
      });
      if (selectedHeroKey() === `s:${address}`) {
        setSelectedHeroKey(null);
      }
      if (focusedAddress() === address) {
        setFocusedAddress(null);
      }
      showToast({
        title: "Server Removed",
        message: `Removed ${address} from Quick Join.`,
        type: "info",
      });
    } catch (err) {
      console.error("Failed to remove server:", err);
      showToast({ title: "Remove Failed", message: String(err), type: "error" });
    }
  };

  return (
    <Show when={open()}>
      <div
        class="modal-overlay"
        onClick={(e) => {
          if (e.target === e.currentTarget) closeServerRoutingModal();
        }}
      >
        <div class="modal server-routing-modal" role="dialog" aria-modal="true">
          {/* Header */}
          <div class="modal-header">
            <div class="modal-header-left">
              <span class="card-section-tag tag-settings-network">SERVERS</span>
              <div>
                <div class="modal-title">Quick Join Servers</div>
                <div class="modal-subtitle">
                  Add servers and choose which instance launches them
                </div>
              </div>
            </div>
            <span class="badge badge--live">
              {quickServers().length} / 6 SERVERS
            </span>
          </div>

          {/* Unified Add Server Composer */}
          <div class="srv-composer">
            <div class="srv-composer-label">Add Server</div>
            <div class="srv-composer-row">
              <input
                ref={addressInputRef}
                type="text"
                class="field-control"
                placeholder={
                  isAtServerLimit()
                    ? "Quick Join deck full (6/6)"
                    : "Server address (e.g. mc.hypixel.net)"
                }
                disabled={isAtServerLimit()}
                value={newAddress()}
                onInput={(e) => setNewAddress(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isAtServerLimit()) handleAddServer();
                }}
              />
              <input
                type="text"
                class="field-control"
                placeholder="Display name (optional)"
                disabled={isAtServerLimit()}
                value={newName()}
                onInput={(e) => setNewName(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isAtServerLimit()) handleAddServer();
                }}
              />
              <button
                type="button"
                class="btn btn--primary"
                disabled={isAtServerLimit() || !newAddress().trim()}
                onClick={handleAddServer}
              >
                Add
              </button>
            </div>
            <div class="srv-composer-route">
              <span class="srv-composer-route-label">Launch with instance</span>
              <Dropdown
                value={newInstanceId()}
                options={instanceOptions()}
                onChange={(val) => setNewInstanceId(val)}
                width="260px"
                disabled={isAtServerLimit()}
                portal
              />
            </div>
          </div>

          {/* Saved Servers List */}
          <div class="modal-body server-routing-body">
            <Show
              when={quickServers().length > 0}
              fallback={
                <div class="empty-state-notice">
                  No servers pinned yet. Enter a server IP above to add one and optionally assign a launch instance.
                </div>
              }
            >
              <div class="server-routing-list">
                <For each={quickServers()}>
                  {(srv) => {
                    const ping = () => serverPings()[srv.address];
                    const linkedInst = () => allInstances().find((i) => i.id === srv.linked_instance_id);
                    const isFocused = () => focusedAddress() === srv.address;

                    return (
                      <div class="server-routing-card" classList={{ focused: isFocused() }}>
                        <div class="routing-card-header">
                          <div class="routing-server-info">
                            <div class="routing-server-thumb">
                              <Show when={ping()?.favicon || srv.favicon} fallback={<IconServer />}>
                                {(icon) => <img src={icon()} alt="" draggable={false} decoding="sync" />}
                              </Show>
                            </div>
                            <div class="routing-server-meta">
                              <div class="routing-server-name">{srv.name}</div>
                              <div class="routing-server-address">
                                {srv.address}
                                <Show when={ping()?.ping_ms != null}>
                                  {" "}· <span style="color: var(--success); font-weight: 600;">{ping()!.ping_ms}ms</span>
                                </Show>
                                <Show when={formatServerVersion(ping()?.version_name || srv.last_ping_version, ping()?.motd || srv.last_ping_motd)}>
                                  {(ver) => ` · MC ${ver()}`}
                                </Show>
                              </div>
                            </div>
                          </div>

                          <button
                            type="button"
                            class="routing-delete-btn tip-side-left"
                            data-tip="Remove server"
                            aria-label={`Remove ${srv.name}`}
                            onClick={() => handleRemove(srv.address)}
                          >
                            <IconTrash2 />
                          </button>
                        </div>

                        {/* Single clean routing shelf (no redundant toggle switch) */}
                        <div class="routing-shelf">
                          <div class="routing-shelf-left">
                            <span class="routing-shelf-label">Launch Instance</span>
                            <span class="routing-shelf-hint">
                              {linkedInst()
                                ? `Auto-launches ${linkedInst()!.name}`
                                : "Prompts instance picker on join"}
                            </span>
                          </div>
                          <Dropdown
                            value={srv.linked_instance_id || ""}
                            options={instanceOptions()}
                            onChange={(val) => handleSetInstance(srv, val || null)}
                            width="250px"
                            portal
                          />
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>

          {/* Footer with clean single-point dismissal */}
          <div class="modal-footer">
            <button
              type="button"
              class="btn btn--primary"
              onClick={closeServerRoutingModal}
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
};

export default ServerRoutingModal;
