// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

//! Download-on-demand install of the Vermeil companion mod jar.
//!
//! The mod jars are published as GitHub release assets on `mod-v*` tags, each
//! release carrying a `companion-manifest.json` that lists every jar's Minecraft
//! version, loaders, URL, SHA-1, and size (see
//! `.github/workflows/mod-release.yml`).
//!
//! At launch, for a **supported** instance with the companion **enabled** (the
//! per-instance toggle), we ensure the matching jar is the active build in the
//! instance's `mods/` — fetching and SHA-1-verifying it the first time it's
//! needed — and when it's toggled off (or unsupported) we **disable** our jar in
//! place by renaming it `.disabled` rather than deleting it, so flipping it back
//! on needs no re-download. The mod reads its data (cape, `vermeil-settings.json`)
//! from the global `companion/` dir (see `instance_cape`).
//!
//! Best-effort throughout: a cosmetic cape must never block or fail a launch, so
//! every network/IO error is logged and swallowed.

use crate::models::instance::Instance;
use crate::services::download::{download_file, DownloadTask};
use crate::services::instance_cape;
use crate::util::{http, paths};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Repo that hosts the companion mod releases.
const REPO: &str = "VermeilDev/Vermeil-Companion";
/// Filename prefix for jars we manage. Only files matching our published naming
/// (`vermeil-<modVersion>+<mcVersion>.jar`) are ever added, disabled, or
/// removed, so a user's own mods are never touched.
const JAR_PREFIX: &str = "vermeil-";
/// Suffix used to disable a managed jar in place (loaders ignore `.jar.disabled`),
/// so toggling the companion off then on needs no re-download.
const DISABLED_SUFFIX: &str = ".disabled";

/// Parse a managed jar filename into `(loader_prefix, mod_version, mc_suffix)`.
/// E.g. `"vermeil-fabric-0.2.4+mc26.3.jar"` -> `("vermeil-fabric", "0.2.4", "mc26.3.jar")`.
fn parse_managed_filename(filename: &str) -> Option<(&str, &str, &str)> {
    let clean = filename.strip_suffix(DISABLED_SUFFIX).unwrap_or(filename);
    if !clean.starts_with(JAR_PREFIX) || !clean.ends_with(".jar") {
        return None;
    }
    let (left, mc_suffix) = clean.split_once('+')?;
    let (prefix, version) = left.rsplit_once('-')?;
    Some((prefix, version, mc_suffix))
}

/// Compare two numeric dotted version strings (e.g. "0.2.5" vs "0.2.4").
fn version_compare(a: &str, b: &str) -> std::cmp::Ordering {
    let pa: Vec<u64> = a.split('.').map(|p| p.parse().unwrap_or(0)).collect();
    let pb: Vec<u64> = b.split('.').map(|p| p.parse().unwrap_or(0)).collect();
    pa.cmp(&pb)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Manifest {
    entries: Vec<ManifestEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CatalogRelease {
    tag_name: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    changelog: Option<String>,
    #[serde(default)]
    release_url: Option<String>,
    entries: Vec<ManifestEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CompanionCatalog {
    releases: Vec<CatalogRelease>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct UpdatedStamp {
    version: String,
    #[serde(default)]
    from_version: Option<String>,
    updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ManifestEntry {
    /// Every Minecraft version this single jar supports. One jar can cover a
    /// whole render-era range (e.g. `["26.1","26.1.1","26.1.2","26.2"]`), so the
    /// launcher matches an instance's exact version against this list.
    #[serde(rename = "minecraftVersions")]
    minecraft_versions: Vec<String>,
    loaders: Vec<String>,
    file: String,
    url: String,
    sha1: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
struct GhRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Debug, Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
}

fn companion_cache_dir() -> PathBuf {
    paths::cache_dir().join("companion")
}

fn central_jars_dir() -> PathBuf {
    companion_cache_dir().join("jars")
}

fn catalog_cache_path() -> PathBuf {
    companion_cache_dir().join("catalog.json")
}

fn updated_stamps_path() -> PathBuf {
    companion_cache_dir().join("updated_stamps.json")
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Duration during which a recently upgraded companion build displays its "Updated" indicator (72h).
const RECENT_UPDATE_WINDOW_SECS: u64 = 72 * 60 * 60;
/// Maximum number of recent published companion releases kept in the local catalog for rollbacks & changelogs.
const MAX_CATALOG_RELEASES: usize = 12;
/// Bounded timeout for non-blocking launch-time auto-upgrade checks so offline/slow networks never delay play.
const LAUNCH_UPGRADE_TIMEOUT: Duration = Duration::from_secs(4);

fn load_updated_stamps() -> HashMap<String, UpdatedStamp> {
    let path = updated_stamps_path();
    fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn record_updated_stamp(instance_id: &str, new_version: &str, from_version: Option<&str>) {
    let mut stamps = load_updated_stamps();
    stamps.insert(
        instance_id.to_string(),
        UpdatedStamp {
            version: new_version.to_string(),
            from_version: from_version.map(|s| s.to_string()),
            updated_at: now_epoch_secs(),
        },
    );
    let path = updated_stamps_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&stamps) {
        let _ = fs::write(&path, json);
    }
}

fn is_stamp_recent(stamp: &UpdatedStamp, active_version: &str, now_secs: u64) -> bool {
    if stamp.version != active_version {
        return false;
    }
    now_secs.saturating_sub(stamp.updated_at) <= RECENT_UPDATE_WINDOW_SECS
}

fn mods_dir(instance_id: &str) -> PathBuf {
    paths::instances_dir().join(instance_id).join(".minecraft").join("mods")
}

/// Whether a filename is one of our managed jars, active or disabled (our naming
/// includes a `+` version separator, so this won't match arbitrary user mods).
pub fn is_managed(name: &str) -> bool {
    is_managed_active(name) || is_managed_disabled(name)
}

/// An active managed jar — our naming, ends `.jar`.
fn is_managed_active(name: &str) -> bool {
    name.starts_with(JAR_PREFIX) && name.contains('+') && name.ends_with(".jar")
}

/// Check if a managed jar prefix matches the instance's loader.
fn loader_matches(prefix: &str, loader: &str) -> bool {
    let expected = format!("vermeil-{}", loader);
    if prefix == expected {
        return true;
    }
    // Quilt natively runs Fabric mods
    if loader == "quilt" && prefix == "vermeil-fabric" {
        return true;
    }
    false
}

/// An active managed jar that matches the requested loader.
fn is_managed_active_for_loader(name: &str, loader: &str) -> bool {
    if !is_managed_active(name) {
        return false;
    }
    if let Some((prefix, _ver, _mc)) = parse_managed_filename(name) {
        loader_matches(prefix, loader)
    } else {
        false
    }
}

/// A disabled managed jar — our naming with the `.disabled` suffix.
fn is_managed_disabled(name: &str) -> bool {
    name.starts_with(JAR_PREFIX) && name.contains('+') && name.ends_with(".jar.disabled")
}

/// Query the companion mod version for an instance directly from its `mods/` directory.
/// Deterministic priority: active jar matching loader -> any active jar -> disabled jar,
/// breaking ties by highest semantic version so filesystem order never picks a stale jar.
/// Returns `None` if no managed companion jar exists on disk for this instance.
pub fn get_companion_version(instance_id: &str, _game_version: &str, loader: &str) -> Option<String> {
    let mods = mods_dir(instance_id);
    let names = read_dir_names(&mods);
    select_companion_version(&names, loader)
}

fn select_companion_version(names: &[String], loader: &str) -> Option<String> {
    let mut best: Option<(u8, String)> = None;
    for name in names {
        let Some((prefix, version, _mc)) = parse_managed_filename(name) else {
            continue;
        };
        let active = is_managed_active(name);
        let matches_loader = loader_matches(prefix, loader);
        let rank: u8 = match (active, matches_loader) {
            (true, true) => 3,
            (true, false) => 2,
            (false, true) => 1,
            (false, false) => 0,
        };
        let replace = match &best {
            None => true,
            Some((best_rank, best_ver)) => {
                rank > *best_rank
                    || (rank == *best_rank
                        && version_compare(version, best_ver) == std::cmp::Ordering::Greater)
            }
        };
        if replace {
            best = Some((rank, version.to_string()));
        }
    }
    best.map(|(_, v)| v)
}

/// Result of `ensure_installed`. Surfaced as a launch-time event so the user
/// can see whether the cape will work this run.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "kebab-case", tag = "kind", content = "detail")]
pub enum CompanionStatus {
    /// Already there or freshly installed — cape will render this run.
    Installed { file: String },
    /// Cape off or instance unsupported — no jar managed (any prior one removed).
    Skipped,
    /// Tried to install but it failed (network / no matching build / disk). The
    /// cape won't render this run; everything else launches fine.
    Failed { reason: String },
}

/// Ensure the companion jar matches this instance's per-instance toggle. Called
/// at launch, before the game starts. Best-effort: never throws.
pub async fn ensure_installed(instance: &Instance) -> CompanionStatus {
    // The per-instance toggle plus the support gate decide it. The mod is a
    // feature host (cape, FOV effects, in-game settings), so its presence is
    // tied to the user wanting it on this instance and the instance being a
    // supported loader + Minecraft version — not to a cape being set.
    let want = instance.companion_enabled && instance_cape::is_supported(instance);
    let mods = mods_dir(&instance.id);

    if !want {
        // Toggled off (or unsupported): disable the jar by renaming it
        // `.disabled` rather than deleting it, so flipping it back on needs no
        // re-download. The game's loader ignores `.jar.disabled`.
        disable_managed(&mods);
        return CompanionStatus::Skipped;
    }

    let loader = instance.loader.loader_type.as_str();

    // If a matching companion jar already exists on disk (active or disabled), try a bounded
    // non-blocking auto-upgrade if a newer release is published; fall back immediately to the
    // existing local jar when offline, rate-limited, or timed out so launches never block.
    let names = read_dir_names(&mods);
    let existing = names
        .iter()
        .find(|n| is_managed_active_for_loader(n, loader))
        .cloned()
        .or_else(|| reenable_existing_for_loader(&mods, loader));

    if let Some(active) = existing {
        if let Ok(Ok(Some(upgraded_file))) = tokio::time::timeout(
            LAUNCH_UPGRADE_TIMEOUT,
            try_auto_upgrade(instance, &mods, &active),
        )
        .await
        {
            return CompanionStatus::Installed { file: upgraded_file };
        }
        return CompanionStatus::Installed { file: active };
    }

    // Missing from instance mods/ → resolve against latest catalog release and install
    match resolve_and_install(instance, &mods).await {
        Ok(file) => CompanionStatus::Installed { file },
        Err(e) => {
            tracing::warn!("Companion mod not installed for instance {}: {}", instance.id, e);
            disable_managed(&mods);
            CompanionStatus::Failed { reason: e }
        }
    }
}

/// Best-effort auto-upgrade when a newer compatible companion build is available in the catalog.
/// Never downgrades a newer local dev build, never deletes the existing jar unless the replacement
/// is SHA-1 verified and written cleanly, and records an update stamp for UI visibility.
async fn try_auto_upgrade(
    instance: &Instance,
    mods: &Path,
    active_file: &str,
) -> Result<Option<String>, String> {
    let (_, current_ver, _) = match parse_managed_filename(active_file) {
        Some(parts) => parts,
        None => return Ok(None),
    };
    let catalog = fetch_catalog(false).await?;
    let loader = instance.loader.loader_type.as_str();
    let latest_entry = match find_latest_matching_entry(&catalog, &instance.game_version, loader) {
        Some(e) => e,
        None => return Ok(None),
    };
    let (_, latest_ver, _) = match parse_managed_filename(&latest_entry.file) {
        Some(parts) => parts,
        None => return Ok(None),
    };
    if version_compare(latest_ver, current_ver) != std::cmp::Ordering::Greater {
        return Ok(None);
    }

    let central_path = ensure_central_jar(&latest_entry).await?;
    let dest = mods.join(&latest_entry.file);
    fs::copy(&central_path, &dest).map_err(|e| format!("copy upgraded companion jar: {}", e))?;
    prune_managed_except(mods, &latest_entry.file);
    record_updated_stamp(&instance.id, latest_ver, Some(current_ver));
    persist_instance_companion_version(&instance.id, latest_ver);
    tracing::info!(
        "Auto-updated companion mod for instance {} from v{} to v{} ({})",
        instance.id,
        current_ver,
        latest_ver,
        latest_entry.file
    );
    Ok(Some(latest_entry.file))
}

fn persist_instance_companion_version(instance_id: &str, version: &str) {
    let meta_path = paths::instances_dir().join(instance_id).join("instance.json");
    if let Ok(raw) = fs::read_to_string(&meta_path) {
        if let Ok(mut inst) = serde_json::from_str::<Instance>(&raw) {
            inst.companion_version = Some(version.to_string());
            if let Ok(json) = serde_json::to_string_pretty(&inst) {
                let _ = fs::write(&meta_path, json);
            }
        }
    }
}

fn find_latest_matching_entry(
    catalog: &CompanionCatalog,
    game_version: &str,
    loader: &str,
) -> Option<ManifestEntry> {
    let mut best: Option<(String, ManifestEntry)> = None;
    for rel in &catalog.releases {
        for entry in &rel.entries {
            let mc_match = entry.minecraft_versions.iter().any(|v| v == game_version);
            let loader_match = entry
                .loaders
                .iter()
                .any(|l| l == loader || (loader == "quilt" && l == "fabric"));
            if mc_match && loader_match {
                let ver = parse_managed_filename(&entry.file)
                    .map(|(_, v, _)| v.to_string())
                    .unwrap_or_else(|| "0.0.0".to_string());
                let is_better = match &best {
                    None => true,
                    Some((best_ver, _)) => version_compare(&ver, best_ver) == std::cmp::Ordering::Greater,
                };
                if is_better {
                    best = Some((ver, entry.clone()));
                }
            }
        }
    }
    best.map(|(_, e)| e)
}

/// Time-To-Live for the companion manifest cache (10 minutes).
const MANIFEST_TTL: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Ensure the companion jar is present in the central `<data_dir>/companion/jars/`
/// cache, downloading and SHA-1 verifying it if missing.
async fn ensure_central_jar(entry: &ManifestEntry) -> Result<PathBuf, String> {
    let jars_dir = central_jars_dir();
    fs::create_dir_all(&jars_dir).map_err(|e| format!("create central jars dir: {}", e))?;
    let central_jar = jars_dir.join(&entry.file);

    // Exact build already in central cache with matching size → fast path.
    if central_jar.exists() {
        if let Ok(meta) = fs::metadata(&central_jar) {
            if meta.len() == entry.size {
                return Ok(central_jar);
            }
        }
    }

    let task = DownloadTask {
        url: entry.url.clone(),
        dest: central_jar.clone(),
        expected_sha1: Some(entry.sha1.clone()),
        expected_size: Some(entry.size),
    };
    download_file(&http::HTTP, &task).await?;
    tracing::info!("Cached companion mod {} in central store", entry.file);
    Ok(central_jar)
}

/// Fetch the manifest, pick the jar for this instance, ensure it's the active
/// build in `mods/`, then prune any other managed jars. Returns the active
/// filename.
///
/// Order of cheap-first paths:
/// 1. Exact build already active in instance `mods/` → return immediately (0 IO, 0 network).
/// 2. Exact build sitting disabled → rename to active (0 network).
/// 3. Otherwise obtain from central cache (or download to central cache), copy to instance `mods/`.
async fn resolve_and_install(instance: &Instance, mods: &Path) -> Result<String, String> {
    let catalog = fetch_catalog(false).await?;
    let loader = instance.loader.loader_type.as_str();

    let entry = find_latest_matching_entry(&catalog, &instance.game_version, loader)
        .ok_or_else(|| {
            format!("no companion build for Minecraft {} ({})", instance.game_version, loader)
        })?;

    fs::create_dir_all(mods).map_err(|e| format!("create mods dir: {}", e))?;

    let dest = mods.join(&entry.file);
    let disabled = mods.join(format!("{}{}", entry.file, DISABLED_SUFFIX));

    // Exact build already active in instance mods/ → fast path, no IO, no network.
    if dest.exists() {
        prune_managed_except(mods, &entry.file);
        return Ok(entry.file);
    }

    // Exact build sitting disabled (user toggled off then on) → re-enable it
    // with a rename, no download.
    if disabled.exists() {
        fs::rename(&disabled, &dest).map_err(|e| format!("re-enable companion jar: {}", e))?;
        prune_managed_except(mods, &entry.file);
        return Ok(entry.file);
    }

    // A newer build (e.g. local development build) already present in mods/ → keep
    // it, never downgrade a newer local jar to an older manifest release.
    if let Some((target_prefix, target_ver, target_mc)) = parse_managed_filename(&entry.file) {
        let existing_files = read_dir_names(mods);
        for name in &existing_files {
            if let Some((ex_prefix, ex_ver, ex_mc)) = parse_managed_filename(name) {
                if ex_prefix == target_prefix
                    && ex_mc == target_mc
                    && version_compare(ex_ver, target_ver) != std::cmp::Ordering::Less
                {
                    if is_managed_active(name) {
                        prune_managed_except(mods, name);
                        return Ok(name.clone());
                    } else if is_managed_disabled(name) {
                        let active_name = name.trim_end_matches(DISABLED_SUFFIX).to_string();
                        fs::rename(mods.join(name), mods.join(&active_name))
                            .map_err(|e| format!("re-enable companion jar: {}", e))?;
                        prune_managed_except(mods, &active_name);
                        return Ok(active_name);
                    }
                }
            }
        }
    }

    // Missing from instance mods/ → obtain from central cache (downloading if missing)
    let central_path = ensure_central_jar(&entry).await?;
    fs::copy(&central_path, &dest).map_err(|e| format!("copy companion jar from central cache: {}", e))?;

    prune_managed_except(mods, &entry.file);
    tracing::info!("Installed companion mod {} into instance {}", entry.file, instance.id);
    Ok(entry.file)
}

/// Fetch the multi-release companion catalog (including changelogs and publish dates),
/// using the local cache if fresh (< 10 min) unless `force_refresh` is true.
/// Falls back gracefully to stale cache if GitHub is unreachable or rate-limited.
async fn fetch_catalog(force_refresh: bool) -> Result<CompanionCatalog, String> {
    let cache_file = catalog_cache_path();

    // 1. Fresh local cache within TTL → fast path
    if !force_refresh {
        if let Ok(meta) = fs::metadata(&cache_file) {
            if let Ok(modified) = meta.modified() {
                if let Ok(elapsed) = modified.elapsed() {
                    if elapsed < MANIFEST_TTL {
                        if let Ok(content) = fs::read_to_string(&cache_file) {
                            if let Ok(catalog) = serde_json::from_str::<CompanionCatalog>(&content) {
                                if !catalog.releases.is_empty() {
                                    return Ok(catalog);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Fetch recent published releases + their companion-manifest.json assets from GitHub
    match fetch_catalog_remote().await {
        Ok(catalog) => {
            if let Some(parent) = cache_file.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Ok(json) = serde_json::to_string_pretty(&catalog) {
                let _ = fs::write(&cache_file, json);
            }
            Ok(catalog)
        }
        Err(net_err) => {
            // 3. Fallback: if network fails (offline, 403 rate limit, etc.),
            // use the cached catalog if available, even if older than TTL.
            if let Ok(content) = fs::read_to_string(&cache_file) {
                if let Ok(catalog) = serde_json::from_str::<CompanionCatalog>(&content) {
                    if !catalog.releases.is_empty() {
                        tracing::warn!(
                            "GitHub catalog fetch failed ({}); using cached companion catalog",
                            net_err
                        );
                        return Ok(catalog);
                    }
                }
            }
            Err(net_err)
        }
    }
}

/// Query GitHub releases API and download the published `companion-manifest.json`
/// for up to `MAX_CATALOG_RELEASES` recent published releases, preserving release notes and dates.
async fn fetch_catalog_remote() -> Result<CompanionCatalog, String> {
    let api = format!("https://api.github.com/repos/{}/releases?per_page=20", REPO);
    let resp = http::send_with_retry(|| {
        http::HTTP.get(&api).header("Accept", "application/vnd.github+json")
    })
    .await?;
    let releases: Vec<GhRelease> = resp
        .json()
        .await
        .map_err(|e| format!("parse releases list: {}", e))?;

    let mut out = Vec::new();
    for rel in releases {
        if rel.draft || !(rel.tag_name.starts_with('v') || rel.tag_name.starts_with("mod-v")) {
            continue;
        }
        let Some(asset) = rel.assets.iter().find(|a| a.name == "companion-manifest.json") else {
            continue;
        };
        match http::send_with_retry(|| http::HTTP.get(&asset.browser_download_url)).await {
            Ok(r) => {
                if let Ok(manifest) = r.json::<Manifest>().await {
                    if !manifest.entries.is_empty() {
                        let clean_body = rel
                            .body
                            .map(|b| b.trim().to_string())
                            .filter(|b| !b.is_empty());
                        out.push(CatalogRelease {
                            tag_name: rel.tag_name,
                            published_at: rel.published_at,
                            changelog: clean_body,
                            release_url: rel.html_url,
                            entries: manifest.entries,
                        });
                        if out.len() >= MAX_CATALOG_RELEASES {
                            break;
                        }
                    }
                }
            }
            Err(e) => {
                tracing::debug!("Skipping companion manifest for {}: {}", rel.tag_name, e);
            }
        }
    }

    if out.is_empty() {
        return Err("no published companion release with companion-manifest.json found".to_string());
    }
    Ok(CompanionCatalog { releases: out })
}

/// Returns the active managed filename in use for the requested loader,
/// re-enabling a matching disabled one if that's all we have. Used only for
/// offline grace when the manifest check fails: we only ever keep a single
/// managed jar per instance, so any present is *the* companion jar.
/// Filenames embed a version *range*, so we match by our naming rather than
/// an exact version. Best-effort on the rename.
fn reenable_existing_for_loader(mods: &Path, loader: &str) -> Option<String> {
    let names = read_dir_names(mods);
    if let Some(active) = names.iter().find(|n| is_managed_active_for_loader(n, loader)) {
        return Some(active.clone());
    }
    let disabled = names.into_iter().find(|n| {
        if !is_managed_disabled(n) {
            return false;
        }
        if let Some((prefix, _ver, _mc)) = parse_managed_filename(n) {
            loader_matches(prefix, loader)
        } else {
            false
        }
    })?;
    let active_name = disabled.trim_end_matches(DISABLED_SUFFIX).to_string();
    match fs::rename(mods.join(&disabled), mods.join(&active_name)) {
        Ok(_) => Some(active_name),
        Err(e) => {
            tracing::warn!("Could not re-enable companion jar {}: {}", disabled, e);
            None
        }
    }
}

/// Disable every active managed jar by renaming it `<name>.disabled` (the loader
/// ignores it), keeping the file so re-enabling needs no re-download. Best-effort.
fn disable_managed(mods: &Path) {
    for name in read_dir_names(mods) {
        if !is_managed_active(&name) {
            continue;
        }
        let from = mods.join(&name);
        let to = mods.join(format!("{}{}", name, DISABLED_SUFFIX));
        if let Err(e) = fs::rename(&from, &to) {
            tracing::warn!("Could not disable companion jar {}: {}", from.display(), e);
        }
    }
}

/// Remove every managed file (active or disabled) except the active `keep`.
/// Cleans up old versions and any stale disabled copy so only the current build
/// remains. Best-effort.
fn prune_managed_except(mods: &Path, keep: &str) {
    for name in read_dir_names(mods) {
        if !is_managed(&name) || name == keep {
            continue;
        }
        let path = mods.join(&name);
        if let Err(e) = fs::remove_file(&path) {
            tracing::warn!("Could not remove companion jar {}: {}", path.display(), e);
        }
    }
}

/// All entry names directly under `mods/` (no recursion). Empty on error.
fn read_dir_names(mods: &Path) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(mods) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                out.push(name.to_string());
            }
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanionRelease {
    pub version: String,
    pub tag_name: String,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub changelog: Option<String>,
    #[serde(default)]
    pub release_url: Option<String>,
}

/// List all published companion releases (newest first) regardless of instance MC version,
/// so the Changelog tab always shows the complete release history.
pub async fn get_all_releases(force_refresh: bool) -> Result<Vec<CompanionRelease>, String> {
    let catalog = fetch_catalog(force_refresh).await?;
    let mut releases: Vec<CompanionRelease> = catalog
        .releases
        .into_iter()
        .map(|rel| {
            let version = rel
                .tag_name
                .trim_start_matches("mod-v")
                .trim_start_matches('v')
                .to_string();
            CompanionRelease {
                version,
                tag_name: rel.tag_name,
                published_at: rel.published_at,
                changelog: rel.changelog,
                release_url: rel.release_url,
            }
        })
        .collect();
    releases.sort_by(|a, b| version_compare(&b.version, &a.version));
    Ok(releases)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanionBuild {
    pub file: String,
    pub version: String,
    pub minecraft_versions: Vec<String>,
    pub loaders: Vec<String>,
    pub size: u64,
    pub is_active: bool,
    #[serde(default)]
    pub is_latest: bool,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub changelog: Option<String>,
    #[serde(default)]
    pub release_url: Option<String>,
    #[serde(default)]
    pub recently_updated: bool,
    #[serde(default)]
    pub updated_from: Option<String>,
    #[serde(default)]
    pub updated_at: Option<u64>,
}

/// List available companion builds compatible with the instance's game version and loader
/// across recent published releases, enriched with release notes, dates, and recent-update status.
pub async fn get_available_builds(
    instance: &Instance,
    force_refresh: bool,
) -> Result<Vec<CompanionBuild>, String> {
    let catalog = fetch_catalog(force_refresh).await?;
    let loader = instance.loader.loader_type.as_str();
    let mods = mods_dir(&instance.id);
    let installed_names = read_dir_names(&mods);
    let stamps = load_updated_stamps();
    let inst_stamp = stamps.get(&instance.id);
    let now_secs = now_epoch_secs();

    let mut seen_files = std::collections::HashSet::new();
    let mut builds = Vec::new();
    for rel in catalog.releases {
        for entry in rel.entries {
            let mc_match = entry.minecraft_versions.iter().any(|v| v == &instance.game_version);
            let loader_match = entry
                .loaders
                .iter()
                .any(|l| l == loader || (loader == "quilt" && l == "fabric"));
            if mc_match && loader_match && seen_files.insert(entry.file.clone()) {
                let version = parse_managed_filename(&entry.file)
                    .map(|(_, v, _)| v.to_string())
                    .unwrap_or_else(|| "unknown".to_string());
                let is_active = installed_names.iter().any(|n| {
                    let clean = n.strip_suffix(DISABLED_SUFFIX).unwrap_or(n);
                    clean == entry.file
                });
                let (recently_updated, updated_from, updated_at) = if is_active {
                    if let Some(st) = inst_stamp {
                        if is_stamp_recent(st, &version, now_secs) {
                            (true, st.from_version.clone(), Some(st.updated_at))
                        } else {
                            (false, None, None)
                        }
                    } else {
                        (false, None, None)
                    }
                } else {
                    (false, None, None)
                };
                builds.push(CompanionBuild {
                    file: entry.file,
                    version,
                    minecraft_versions: entry.minecraft_versions,
                    loaders: entry.loaders,
                    size: entry.size,
                    is_active,
                    is_latest: false,
                    published_at: rel.published_at.clone(),
                    changelog: rel.changelog.clone(),
                    release_url: rel.release_url.clone(),
                    recently_updated,
                    updated_from,
                    updated_at,
                });
            }
        }
    }
    builds.sort_by(|a, b| version_compare(&b.version, &a.version));
    if let Some(first) = builds.first_mut() {
        first.is_latest = true;
    }
    Ok(builds)
}

/// Reinstall, upgrade, or switch to a specific companion build on this instance.
pub async fn install_build(instance: &Instance, file_name: Option<&str>) -> Result<String, String> {
    let catalog = fetch_catalog(false).await?;
    let loader = instance.loader.loader_type.as_str();

    let entry = if let Some(target_file) = file_name {
        catalog
            .releases
            .iter()
            .flat_map(|r| r.entries.iter())
            .find(|e| e.file == target_file)
            .cloned()
            .ok_or_else(|| format!("Companion build '{}' not found in catalog", target_file))?
    } else {
        find_latest_matching_entry(&catalog, &instance.game_version, loader)
            .ok_or_else(|| {
                format!("No companion build for Minecraft {} ({})", instance.game_version, loader)
            })?
    };

    let mods = mods_dir(&instance.id);
    fs::create_dir_all(&mods).map_err(|e| format!("create mods dir: {}", e))?;

    let prev_version = get_companion_version(&instance.id, &instance.game_version, loader);

    // Download / verify from central cache
    let central_path = ensure_central_jar(&entry).await?;
    let dest = if instance.companion_enabled {
        mods.join(&entry.file)
    } else {
        mods.join(format!("{}{}", entry.file, DISABLED_SUFFIX))
    };

    // Remove any previous companion jars first so clean replace happens
    for name in read_dir_names(&mods) {
        if is_managed(&name) {
            let _ = fs::remove_file(mods.join(name));
        }
    }

    fs::copy(&central_path, &dest).map_err(|e| format!("copy companion jar: {}", e))?;
    tracing::info!("Installed companion mod build {} to instance {}", entry.file, instance.id);

    let version = parse_managed_filename(&entry.file)
        .map(|(_, v, _)| v.to_string())
        .unwrap_or_else(|| "installed".to_string());

    if let Some(prev) = prev_version.as_deref() {
        if version_compare(&version, prev) == std::cmp::Ordering::Greater {
            record_updated_stamp(&instance.id, &version, Some(prev));
        }
    }

    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_managed_jar_detection() {
        // Modern multi-loader naming from Stonecutter
        assert!(is_managed_active("vermeil-fabric-0.1.9+mc26.3.jar"));
        assert!(is_managed_active("vermeil-neoforge-0.1.9+mc26.3.jar"));
        assert!(is_managed_active("vermeil-fabric-0.1.9+mc1.21.11.jar"));

        // Legacy Forge 1.8.9 naming
        assert!(is_managed_active("vermeil-0.1.8+1.8.9.jar"));

        // Disabled variants
        assert!(is_managed_disabled("vermeil-fabric-0.1.9+mc26.3.jar.disabled"));
        assert!(is_managed_disabled("vermeil-0.1.8+1.8.9.jar.disabled"));

        // User mods must NEVER be matched as managed
        assert!(!is_managed("sodium-fabric-0.5.8+mc1.20.4.jar"));
        assert!(!is_managed("iris-1.7.0.jar"));
        assert!(!is_managed("vermeil.jar")); // missing + version separator
        assert!(!is_managed("vermeil-custom.jar"));
    }

    #[test]
    fn test_manifest_serde_roundtrip() {
        let json = r#"{
            "entries": [
                {
                    "minecraftVersions": ["26.3", "26.2"],
                    "loaders": ["fabric", "quilt"],
                    "file": "vermeil-fabric-0.1.9+mc26.3.jar",
                    "url": "https://example.com/mod.jar",
                    "sha1": "da39a3ee5e6b4b0d3255bfef95601890afd80709",
                    "size": 54321
                }
            ]
        }"#;

        let manifest: Manifest = serde_json::from_str(json).expect("deserialize manifest");
        assert_eq!(manifest.entries.len(), 1);
        let entry = &manifest.entries[0];
        assert_eq!(entry.file, "vermeil-fabric-0.1.9+mc26.3.jar");
        assert_eq!(entry.loaders, vec!["fabric", "quilt"]);
        assert_eq!(entry.minecraft_versions, vec!["26.3", "26.2"]);
        assert_eq!(entry.size, 54321);

        // Verify it serializes cleanly for caching
        let serialized = serde_json::to_string_pretty(&manifest).expect("serialize manifest");
        let parsed_back: Manifest = serde_json::from_str(&serialized).expect("re-parse manifest");
        assert_eq!(parsed_back.entries[0].file, entry.file);
    }

    #[test]
    fn test_parse_managed_filename_and_version_compare() {
        assert_eq!(
            parse_managed_filename("vermeil-fabric-0.2.4+mc26.3.jar"),
            Some(("vermeil-fabric", "0.2.4", "mc26.3.jar"))
        );
        assert_eq!(
            parse_managed_filename("vermeil-neoforge-0.2.5+mc26.3.jar"),
            Some(("vermeil-neoforge", "0.2.5", "mc26.3.jar"))
        );
        assert_eq!(
            parse_managed_filename("vermeil-0.2.4+1.8.9.jar"),
            Some(("vermeil", "0.2.4", "1.8.9.jar"))
        );
        assert_eq!(
            parse_managed_filename("vermeil-fabric-0.2.5+mc26.3.jar.disabled"),
            Some(("vermeil-fabric", "0.2.5", "mc26.3.jar"))
        );
        assert_eq!(parse_managed_filename("sodium-fabric-0.5.8+mc1.20.4.jar"), None);
        assert_eq!(parse_managed_filename("vermeil.jar"), None);

        assert_eq!(version_compare("0.2.5", "0.2.4"), std::cmp::Ordering::Greater);
        assert_eq!(version_compare("0.2.4", "0.2.5"), std::cmp::Ordering::Less);
        assert_eq!(version_compare("0.2.4", "0.2.4"), std::cmp::Ordering::Equal);
        assert_eq!(version_compare("0.10.0", "0.2.0"), std::cmp::Ordering::Greater);
        assert_eq!(version_compare("1.0.0", "0.9.9"), std::cmp::Ordering::Greater);
    }

    #[test]
    fn test_loader_matching() {
        assert!(loader_matches("vermeil-fabric", "fabric"));
        assert!(loader_matches("vermeil-fabric", "quilt")); // Quilt runs Fabric mods
        assert!(loader_matches("vermeil-neoforge", "neoforge"));
        assert!(loader_matches("vermeil-forge", "forge"));
        assert!(!loader_matches("vermeil-fabric", "neoforge"));
        assert!(!loader_matches("vermeil-neoforge", "fabric"));

        assert!(is_managed_active_for_loader("vermeil-fabric-0.2.4+mc26.3.jar", "fabric"));
        assert!(is_managed_active_for_loader("vermeil-fabric-0.2.4+mc26.3.jar", "quilt"));
        assert!(!is_managed_active_for_loader("vermeil-fabric-0.2.4+mc26.3.jar", "neoforge"));
        assert!(is_managed_active_for_loader("vermeil-neoforge-0.2.4+mc26.3.jar", "neoforge"));
    }

    #[test]
    fn test_companion_build_sorting() {
        let mut versions = vec!["0.2.0", "0.2.5", "0.2.4", "0.1.9"];
        versions.sort_by(|a, b| version_compare(b, a));
        assert_eq!(versions, vec!["0.2.5", "0.2.4", "0.2.0", "0.1.9"]);
    }

    #[test]
    fn test_recent_update_stamp_window() {
        let stamp = UpdatedStamp {
            version: "0.3.2".to_string(),
            from_version: Some("0.3.0".to_string()),
            updated_at: 100_000,
        };
        assert!(is_stamp_recent(&stamp, "0.3.2", 100_000 + 3600));
        assert!(!is_stamp_recent(&stamp, "0.3.0", 100_000 + 3600));
        assert!(!is_stamp_recent(
            &stamp,
            "0.3.2",
            100_000 + RECENT_UPDATE_WINDOW_SECS + 1
        ));
    }

    #[test]
    fn test_find_latest_matching_entry_picks_highest_version() {
        let catalog = CompanionCatalog {
            releases: vec![
                CatalogRelease {
                    tag_name: "v0.3.0".to_string(),
                    published_at: None,
                    changelog: None,
                    release_url: None,
                    entries: vec![ManifestEntry {
                        minecraft_versions: vec!["1.21.11".to_string()],
                        loaders: vec!["neoforge".to_string()],
                        file: "vermeil-neoforge-0.3.0+mc1.21.11.jar".to_string(),
                        url: "https://example.com/0.3.0.jar".to_string(),
                        sha1: "aaa".to_string(),
                        size: 100,
                    }],
                },
                CatalogRelease {
                    tag_name: "v0.3.2".to_string(),
                    published_at: None,
                    changelog: Some("## Fixed\n- Unified camp anchors".to_string()),
                    release_url: None,
                    entries: vec![ManifestEntry {
                        minecraft_versions: vec!["1.21.11".to_string()],
                        loaders: vec!["neoforge".to_string()],
                        file: "vermeil-neoforge-0.3.2+mc1.21.11.jar".to_string(),
                        url: "https://example.com/0.3.2.jar".to_string(),
                        sha1: "bbb".to_string(),
                        size: 200,
                    }],
                },
            ],
        };
        let best = find_latest_matching_entry(&catalog, "1.21.11", "neoforge")
            .expect("should find matching entry");
        assert_eq!(best.file, "vermeil-neoforge-0.3.2+mc1.21.11.jar");
    }

    #[test]
    fn test_select_companion_version_prefers_active_loader_and_highest() {
        let names = vec![
            "vermeil-fabric-0.4.0+mc26.3.jar.disabled".to_string(),
            "vermeil-fabric-0.4.1+mc26.3.jar".to_string(),
            "vermeil-fabric-0.5.0+mc26.3.jar".to_string(),
            "vermeil-neoforge-0.9.0+mc26.3.jar".to_string(),
        ];
        assert_eq!(select_companion_version(&names, "fabric").as_deref(), Some("0.5.0"));
        assert_eq!(select_companion_version(&names, "quilt").as_deref(), Some("0.5.0"));
        assert_eq!(select_companion_version(&names, "neoforge").as_deref(), Some("0.9.0"));

        let disabled_only = vec![
            "vermeil-fabric-0.4.0+mc26.3.jar.disabled".to_string(),
            "vermeil-fabric-0.5.0+mc26.3.jar.disabled".to_string(),
        ];
        assert_eq!(select_companion_version(&disabled_only, "fabric").as_deref(), Some("0.5.0"));
        assert_eq!(select_companion_version(&[], "fabric"), None);
    }
}
