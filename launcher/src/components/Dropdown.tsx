// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

import { Component, For, Show, createSignal, createMemo, createEffect, onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import { IconChevronDown } from "./Icons";

export interface DropdownOption {
  value: string;
  label: string;
  badge?: string;
}

export interface DropdownProps {
  options: DropdownOption[];
  value: string;
  onChange: (value: string) => void;
  prefix?: string;
  /** Optional width constraint */
  width?: string;
  /** When true, the control is greyed out and can't be opened. */
  disabled?: boolean;
  /** Open the options panel upward (above the trigger) instead of downward.
   *  Use when the dropdown sits near the bottom of its container so the list
   *  doesn't overflow and trigger a scrollbar. */
  openUp?: boolean;
  /** Render the options panel in a fixed-position Portal anchored to the
   *  trigger's viewport rect so overflow:hidden/auto modals never clip it. */
  portal?: boolean;
  /** Enable search filtering within options list */
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyMessage?: string;
}

/**
 * Custom styled dropdown that matches the game version selector design.
 * Replaces native <select> elements for consistent cross-platform appearance.
 */
const Dropdown: Component<DropdownProps> = (props) => {
  const [open, setOpen] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [portalStyle, setPortalStyle] = createSignal<Record<string, string>>({});
  let containerRef: HTMLDivElement | undefined;
  let portalMenuRef: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;

  const updatePortalPosition = () => {
    if (!props.portal || !containerRef) return;
    const rect = containerRef.getBoundingClientRect();
    const maxH = props.searchable ? 240 : 210;
    const estH = Math.min(maxH, props.options.length * 34 + (props.searchable ? 42 : 12));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const shouldFlipUp = Boolean(props.openUp) || (spaceBelow < estH && rect.top > estH + 12);
    const menuWidth = Math.max(rect.width, 180);
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - menuWidth - 10));

    if (shouldFlipUp) {
      setPortalStyle({
        position: "fixed",
        left: `${left}px`,
        bottom: `${window.innerHeight - rect.top + 4}px`,
        top: "auto",
        width: `${menuWidth}px`,
        "max-height": `${Math.min(maxH, Math.max(120, rect.top - 16))}px`,
      });
    } else {
      setPortalStyle({
        position: "fixed",
        left: `${left}px`,
        top: `${rect.bottom + 4}px`,
        bottom: "auto",
        width: `${menuWidth}px`,
        "max-height": `${Math.min(maxH, Math.max(120, spaceBelow))}px`,
      });
    }
  };

  const selectedLabel = () => {
    const opt = props.options.find(o => o.value === props.value);
    return opt?.label ?? (props.value || "Any");
  };

  const filteredOptions = createMemo(() => {
    if (!props.searchable) return props.options;
    const q = searchQuery().trim().toLowerCase();
    if (!q) return props.options;
    return props.options.filter(o =>
      o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q)
    );
  });

  createEffect(() => {
    if (!open()) return;
    setSearchQuery("");
    if (props.portal) {
      updatePortalPosition();
    }
    if (props.searchable) {
      setTimeout(() => searchInputRef?.focus(), 40);
    }
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (containerRef?.contains(target) || portalMenuRef?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    const handleViewportChange = (e: Event) => {
      if (!props.portal) return;
      if (e.type === "scroll" && portalMenuRef && e.target instanceof Node && portalMenuRef.contains(e.target)) {
        return;
      }
      updatePortalPosition();
    };
    window.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("keydown", handleKeyDown, true);
    if (props.portal) {
      window.addEventListener("resize", handleViewportChange);
      window.addEventListener("scroll", handleViewportChange, true);
    }
    onCleanup(() => {
      window.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("keydown", handleKeyDown, true);
      if (props.portal) {
        window.removeEventListener("resize", handleViewportChange);
        window.removeEventListener("scroll", handleViewportChange, true);
      }
    });
  });

  const renderOptionsContent = () => (
    <>
      <Show when={props.searchable}>
        <input
          ref={searchInputRef}
          class="custom-dropdown-search"
          placeholder={props.searchPlaceholder || "Search..."}
          value={searchQuery()}
          onInput={(e) => setSearchQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setOpen(false);
            } else if (e.key === "Enter" && filteredOptions().length > 0) {
              props.onChange(filteredOptions()[0].value);
              setOpen(false);
            }
          }}
          onClick={(e) => e.stopPropagation()}
        />
      </Show>
      <div
        class={props.searchable || props.portal ? "custom-dropdown-scroll" : undefined}
        style={props.searchable || props.portal ? "overflow-y:auto; flex:1;" : undefined}
      >
        <For each={filteredOptions()}>
          {(opt) => (
            <div
              class="custom-dropdown-option"
              classList={{ selected: props.value === opt.value }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { props.onChange(opt.value); setOpen(false); }}
              style={opt.badge ? "display:flex; justify-content:space-between; align-items:center;" : undefined}
            >
              <span>{opt.label}</span>
              <Show when={opt.badge}>
                <span style="font-size:10px; color:var(--accent); font-weight:700; opacity:0.9; margin-left:8px;">
                  {opt.badge}
                </span>
              </Show>
            </div>
          )}
        </For>
        <Show when={filteredOptions().length === 0}>
          <div class="custom-dropdown-empty">{props.emptyMessage || "No matching options"}</div>
        </Show>
      </div>
    </>
  );

  return (
    <div
      ref={containerRef}
      class="custom-dropdown"
      classList={{ disabled: props.disabled, open: open() }}
      style={props.width ? `width:${props.width}` : "width:auto;min-width:120px"}
      tabIndex={props.disabled ? -1 : 0}
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null;
        if (next && (containerRef?.contains(next) || portalMenuRef?.contains(next))) return;
        setTimeout(() => setOpen(false), 150);
      }}
    >
      <div
        class="custom-dropdown-selected"
        onClick={() => { if (!props.disabled) setOpen(!open()); }}
      >
        <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
          {props.prefix ? props.prefix : ""}{selectedLabel()}
        </span>
        <span class="custom-dropdown-arrow" classList={{ open: open() }}><IconChevronDown /></span>
      </div>
      <Show when={open() && !props.disabled}>
        <Show
          when={props.portal}
          fallback={
            <div
              class="custom-dropdown-options"
              classList={{ up: props.openUp }}
              style={props.searchable ? "max-height:240px; display:flex; flex-direction:column; overflow:hidden;" : "max-height:180px"}
            >
              {renderOptionsContent()}
            </div>
          }
        >
          <Portal>
            <div
              ref={portalMenuRef}
              class="custom-dropdown-options custom-dropdown-options--floating"
              style={portalStyle()}
            >
              {renderOptionsContent()}
            </div>
          </Portal>
        </Show>
      </Show>
    </div>
  );
};

export default Dropdown;
