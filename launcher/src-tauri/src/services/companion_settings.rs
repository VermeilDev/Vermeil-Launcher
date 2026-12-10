// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

//! The Vermeil companion mod's own settings file — `vermeil-settings.json` in the
//! shared companion data dir (`<data>/companion/`).
//!
//! This is the single store for everything the mod *does* — cape on/off + frame
//! timing, FOV effects, and future features — as opposed to whether the mod is
//! installed (that's the per-instance toggle in `companion_mod`). It lives once
//! in the shared dir, so a setting changed in-game persists across every
//! supported Minecraft version.
//!
//! Layout convention: settings live here, grouped by feature; bulk/asset data
//! lives in per-feature subfolders (e.g. the cape texture at `companion/cape/`).
//!
//! Round-trip, mirroring the `options.txt` bridge in [`crate::services::video_options`]:
//! - **Write (pre-launch)** — [`write_for_launch`] writes the file from the
//!   launcher's stored settings, so the launcher is authoritative at launch time.
//! - **Live update** — [`update_cape`] rewrites just the cape section while
//!   preserving the rest, so toggling the cape in the launcher live-reloads a
//!   running instance (the mod polls this file).
//! - **Read (post-exit)** — [`read_back`] parses the file the mod may have changed
//!   in-game, so those changes flow back into the launcher's own settings.
//!
//! Best-effort throughout: a cosmetic settings file must never block or fail a
//! launch.

use crate::models::settings::LauncherSettings;
use crate::util::paths;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// `vermeil-settings.json` lives at the root of the companion dir.
fn settings_path() -> PathBuf {
    paths::data_dir().join("companion").join("vermeil-settings.json")
}

/// The mod-facing settings. JSON keys are camelCase to match the mod's reader.
/// Settings are grouped by feature; each field carries a default so a partial /
/// hand-edited file still loads. The launcher creates this file with the full
/// default schema up front (see [`ensure_scaffold`]), so every feature's settings
/// are always present.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VermeilSettings {
    /// Active launcher theme colors synced for the in-game Vermeil UI.
    #[serde(default)]
    pub theme: CompanionTheme,
    /// Custom cape feature settings.
    #[serde(default)]
    pub cape: CapeSettings,
    /// FOV-effects scale in `[0.0, 1.0]`, `1.0` = vanilla. Written by the launcher
    /// and displayed on every companion version (bound natively on 1.16+ and
    /// via ASM on 1.8.9).
    #[serde(rename = "fovEffectsScale", default = "default_scale")]
    pub fov_effects_scale: f64,
    /// Preserves mod-owned sections (`titleScreen`, `qol`, `hud`, etc.) across
    /// launcher read-modify-write passes so in-game drawer edits are never clobbered.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// Active Obsidian Studio accent synced from the launcher's selected theme.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompanionTheme {
    pub id: String,
    pub accent: String,
    #[serde(rename = "accentShelf")]
    pub accent_shelf: String,
}

impl CompanionTheme {
    pub fn from_theme_id(id: &str) -> Self {
        match id {
            "emerald" => Self {
                id: "emerald".to_string(),
                accent: "#35b080".to_string(),
                accent_shelf: "#1b6c4c".to_string(),
            },
            "inferno" => Self {
                id: "inferno".to_string(),
                accent: "#dc7848".to_string(),
                accent_shelf: "#8e401c".to_string(),
            },
            "stealth" => Self {
                id: "stealth".to_string(),
                accent: "#ccd3de".to_string(),
                accent_shelf: "#6d7584".to_string(),
            },
            "deep-ocean" => Self {
                id: "deep-ocean".to_string(),
                accent: "#5595f2".to_string(),
                accent_shelf: "#2556a2".to_string(),
            },
            "void" => Self {
                id: "void".to_string(),
                accent: "#ba74e3".to_string(),
                accent_shelf: "#6e3392".to_string(),
            },
            _ => Self {
                id: "neon-aurora".to_string(),
                accent: "#8270f5".to_string(),
                accent_shelf: "#4b3ac0".to_string(),
            },
        }
    }
}

impl Default for CompanionTheme {
    fn default() -> Self {
        Self::from_theme_id("neon-aurora")
    }
}

/// Cape on/off and animation speed. The texture itself lives at
/// `companion/cape/cape.png` (not in this file).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapeSettings {
    /// Whether the cape renders (when a texture is present). Default true.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Per-frame duration for an animated cape (ms). Absent for a static cape.
    #[serde(rename = "frameTimeMs", default, skip_serializing_if = "Option::is_none")]
    pub frame_time_ms: Option<u32>,
}

fn default_true() -> bool {
    true
}
fn default_scale() -> f64 {
    1.0
}

impl Default for VermeilSettings {
    fn default() -> Self {
        Self {
            theme: CompanionTheme::default(),
            cape: CapeSettings::default(),
            fov_effects_scale: 1.0,
            extra: serde_json::Map::new(),
        }
    }
}

impl Default for CapeSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            frame_time_ms: None,
        }
    }
}

/// Create the companion dir scaffold — the `cape/` subfolder and a default
/// `vermeil-settings.json` — up front so the layout and a fully-populated settings
/// file always exist, independent of whether a cape has been set. Run once at
/// launcher startup. Idempotent: never overwrites an existing settings file.
pub fn ensure_scaffold() {
    let dir = paths::data_dir().join("companion");
    if let Err(e) = std::fs::create_dir_all(dir.join("cape")) {
        tracing::warn!("Could not create companion cape scaffold: {}", e);
        return;
    }
    if let Err(e) = std::fs::create_dir_all(dir.join("scenes")) {
        tracing::warn!("Could not create companion scenes scaffold: {}", e);
    }
    if read_back().is_none() {
        write(&VermeilSettings::default());
    }
}

/// Write `vermeil-settings.json` from the launcher's stored settings, before
/// launch. Preserves mod-owned sections (`titleScreen`, `qol`, `hud`) already on
/// disk while updating launcher-authoritative `theme`, `cape`, and `fovEffectsScale`.
pub fn write_for_launch(settings: &LauncherSettings) {
    let mut vs = read_back().unwrap_or_default();
    vs.theme = CompanionTheme::from_theme_id(&settings.theme);
    vs.cape = CapeSettings {
        enabled: settings.ingame_cape.enabled,
        frame_time_ms: settings.ingame_cape.frame_time_ms,
    };
    vs.fov_effects_scale = settings.video_settings.fov_effects.unwrap_or(1.0);
    write(&vs);
}

/// Rewrite just the cape section, preserving everything else in the file.
pub fn update_cape(enabled: bool, frame_time_ms: Option<u32>) {
    let mut vs = read_back().unwrap_or_default();
    vs.cape = CapeSettings { enabled, frame_time_ms };
    write(&vs);
}

/// Rewrite just the theme section, preserving everything else in the file so a
/// running Minecraft instance immediately adopts the newly selected launcher theme.
pub fn update_theme(theme_id: &str) {
    let mut vs = read_back().unwrap_or_default();
    vs.theme = CompanionTheme::from_theme_id(theme_id);
    write(&vs);
}

/// Read `vermeil-settings.json` back, or `None` if it's absent or unreadable. The
/// mod may have changed it in-game; the caller merges the values it owns into
/// launcher settings.
pub fn read_back() -> Option<VermeilSettings> {
    let content = std::fs::read_to_string(settings_path()).ok()?;
    serde_json::from_str(&content).ok()
}

/// Serialize and atomically write the file, creating the companion dir if needed.
/// Best-effort — logs and swallows errors so it never blocks a launch.
fn write(vs: &VermeilSettings) {
    let path = settings_path();
    if let Some(parent) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            tracing::warn!("Could not create companion dir for vermeil-settings.json: {}", e);
            return;
        }
    }
    match serde_json::to_string_pretty(vs) {
        Ok(json) => {
            if let Err(e) = paths::atomic_write(&path, json.as_bytes()) {
                tracing::warn!("Could not write vermeil-settings.json: {}", e);
            }
        }
        Err(e) => tracing::warn!("Could not serialize vermeil-settings.json: {}", e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_mapping_covers_all_six_themes() {
        assert_eq!(CompanionTheme::from_theme_id("neon-aurora").accent, "#8270f5");
        assert_eq!(CompanionTheme::from_theme_id("emerald").accent, "#35b080");
        assert_eq!(CompanionTheme::from_theme_id("inferno").accent, "#dc7848");
        assert_eq!(CompanionTheme::from_theme_id("stealth").accent, "#ccd3de");
        assert_eq!(CompanionTheme::from_theme_id("deep-ocean").accent, "#5595f2");
        assert_eq!(CompanionTheme::from_theme_id("void").accent, "#ba74e3");
        assert_eq!(CompanionTheme::from_theme_id("unknown").id, "neon-aurora");
    }

    #[test]
    fn extra_companion_sections_survive_roundtrip() {
        let raw = r##"{
            "theme": { "id": "emerald", "accent": "#35b080", "accentShelf": "#1b6c4c" },
            "cape": { "enabled": true },
            "fovEffectsScale": 0.75,
            "titleScreen": { "enabled": true, "scene": "custom", "embers": true },
            "qol": { "zoomEnabled": true, "lowFire": true },
            "hud": { "enabled": true, "showFps": true }
        }"##;
        let mut parsed: VermeilSettings = serde_json::from_str(raw).expect("parse");
        parsed.theme = CompanionTheme::from_theme_id("void");
        let serialized = serde_json::to_string(&parsed).expect("serialize");
        let back: serde_json::Value = serde_json::from_str(&serialized).expect("reparse");
        assert_eq!(back["theme"]["id"], "void");
        assert_eq!(back["titleScreen"]["scene"], "custom");
        assert_eq!(back["qol"]["lowFire"], true);
        assert_eq!(back["hud"]["showFps"], true);
    }
}
