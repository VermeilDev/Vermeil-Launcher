// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

//! Serverless Instance Share Code (`VML`) blueprint codec, previewer, and importer.
//!
//! Format: `"VML"` + Base62_Chunked(Zlib_Best(JSON(ShareCodePayload)))
//! - 100% alphanumeric (`[0-9A-Za-z]`) with no separators so a double-click in Discord or
//!   browsers selects the entire code without word-boundary splitting or Markdown italics.
//! - Zero arbitrary URLs: only Modrinth/CurseForge `(project_id, version_id)` pairs are
//!   encoded, and all API-returned URLs/filenames are strictly host-allowlisted and sanitized.
//! - Decompression-bomb safe: input string capped at 16 KB; `ZlibDecoder` wrapped in
//!   `std::io::Read::take(65_536)` (64 KB hard ceiling) with built-in Adler32 integrity check.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::sync::Mutex;

use base64::Engine as _;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};

use crate::models::instance::{
    Instance, JavaConfig, LoaderConfig, LoaderType, ModEntry, WindowConfig,
};
use crate::services::download::DownloadTask;
use crate::services::prepare::prepare_with_extras;
use crate::util::paths;
use tauri::Emitter;

const SHARE_CODE_PREFIX: &str = "VML";
pub const CLOUDFLARE_SHARE_API: &str = "https://share.vermeillauncher.workers.dev";
const VERMEIL_CLIENT_KEY: &str = match option_env!("VERMEIL_CLIENT_KEY") {
    Some(val) => val,
    None => "",
};
const MAX_CODE_CHARS: usize = 16_384;
const MAX_DECOMPRESSED_BYTES: u64 = 65_536;
const MAX_SHARE_ITEMS: usize = 500;
const EXPORT_CLOUD_TIMEOUT_MS: u64 = 1_800;
const CLOUD_OFFLINE_COOLDOWN_SECS: u64 = 30;
const PREVIEW_ENRICH_TIMEOUT_SECS: u64 = 3;
const RESOLVED_CACHE_MAX_ENTRIES: usize = 16;
const DEFAULT_CLOUD_TTL_SECS: u64 = 900;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShareExportResult {
    pub code: String,
    pub is_cloud: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_in_seconds: Option<u64>,
    #[serde(default)]
    pub skipped_local_count: usize,
}

#[derive(Debug, Clone)]
struct CachedExport {
    fingerprint: String,
    result: ShareExportResult,
    expires_at: Instant,
}

static RESOLVED_PAYLOAD_CACHE: LazyLock<Mutex<HashMap<String, (ShareCodePayload, Instant)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static EXPORT_RESULT_CACHE: LazyLock<Mutex<HashMap<String, CachedExport>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static CLOUD_OFFLINE_UNTIL: LazyLock<Mutex<Option<Instant>>> =
    LazyLock::new(|| Mutex::new(None));
static FILE_SHA1_CACHE: LazyLock<Mutex<HashMap<String, (u64, u64, String)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Decodes a hex string into bytes without pulling in an external `hex` crate.
fn decode_hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}
const BASE62_ALPHABET: &[u8; 62] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// Compact item tuple serialized inside `ShareCodePayload`:
/// `(source_enum, project_id, version_id, category_enum, enabled)`
/// - `source_enum`: `0` = Modrinth, `1` = CurseForge
/// - `category_enum`: `0` = mod (`mods/`), `1` = shader (`shaderpacks/`), `2` = resourcepack (`resourcepacks/`)
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ShareItemTuple(pub u8, pub String, pub String, pub u8, pub bool);

/// Base Modpack Reference (`bp`): `(platform, project_id, version_id, mod_count, shader_count, rp_count)`
/// - `platform`: `"m"` = Modrinth, `"c"` = CurseForge
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BasePackRef(
    pub String,
    pub String,
    pub String,
    pub usize,
    pub usize,
    pub usize,
);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ShareItemMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub t: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub v: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub i: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ShareCodePayload {
    pub v: u8,
    pub n: String,
    pub mc: String,
    pub l: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lv: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bp: Option<BasePackRef>,
    pub items: Vec<ShareItemTuple>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub meta: Vec<ShareItemMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharePreviewItem {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
    pub category: String, // "mod", "shader", "resourcepack"
    pub source: String,   // "Modrinth" or "CurseForge"
    pub enabled: bool,
}

/// Instant preview returned to `ImportInstance.tsx` on scan.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShareCodePreview {
    pub name: String,
    pub game_version: String,
    pub loader_type: String,
    pub loader_version: Option<String>,
    pub icon_url: Option<String>,
    pub mod_count: usize,
    pub shader_count: usize,
    pub resourcepack_count: usize,
    #[serde(default)]
    pub datapack_count: usize,
    pub total_count: usize,
    pub is_modpack: bool,
    pub base_pack_platform: Option<String>,
    pub base_pack_id: Option<String>,
    #[serde(default)]
    pub offline_partial: bool,
    pub items: Vec<SharePreviewItem>,
}

// ─── Fixed-Block Base62 Codec (8 bytes <-> 11 Base62 chars, O(N), 0 deps) ──

/// Encodes an arbitrary byte slice into Base62 (`[0-9A-Za-z]`).
/// Frames the payload with a 4-byte big-endian length prefix and encodes 8-byte (`u64`)
/// blocks into 11 Base62 characters each ($62^{11} = 5.20 \times 10^{19} > 2^{64} = 1.84 \times 10^{19}$).
pub fn base62_encode(data: &[u8]) -> String {
    let mut framed = Vec::with_capacity(4 + data.len());
    framed.extend_from_slice(&(data.len() as u32).to_be_bytes());
    framed.extend_from_slice(data);

    let num_chunks = framed.len().div_ceil(8);
    let mut out = String::with_capacity(num_chunks * 11);

    for chunk in framed.chunks(8) {
        let mut buf = [0u8; 8];
        buf[..chunk.len()].copy_from_slice(chunk);
        let mut val = u64::from_be_bytes(buf) as u128;

        let mut chars = [b'0'; 11];
        for i in (0..11).rev() {
            chars[i] = BASE62_ALPHABET[(val % 62) as usize];
            val /= 62;
        }
        // Safe because BASE62_ALPHABET is strictly ASCII
        out.push_str(std::str::from_utf8(&chars).unwrap_or(""));
    }
    out
}

/// Decodes a Base62 string produced by `base62_encode` back into raw bytes.
pub fn base62_decode(encoded: &str) -> Result<Vec<u8>, String> {
    if encoded.is_empty() || !encoded.len().is_multiple_of(11) {
        return Err("Invalid share code length (must be a multiple of 11 characters).".to_string());
    }

    let num_chunks = encoded.len() / 11;
    let mut framed = Vec::with_capacity(num_chunks * 8);

    for chunk in encoded.as_bytes().chunks(11) {
        let mut val: u128 = 0;
        for &b in chunk {
            let digit = match b {
                b'0'..=b'9' => (b - b'0') as u128,
                b'A'..=b'Z' => (b - b'A' + 10) as u128,
                b'a'..=b'z' => (b - b'a' + 36) as u128,
                _ => {
                    return Err(
                        "Invalid character in share code (expected alphanumeric Base62)."
                            .to_string(),
                    )
                }
            };
            val = val * 62 + digit;
        }
        if val > u64::MAX as u128 {
            return Err("Corrupted share code chunk (exceeds 64-bit bound).".to_string());
        }
        framed.extend_from_slice(&(val as u64).to_be_bytes());
    }

    if framed.len() < 4 {
        return Err("Truncated share code header.".to_string());
    }
    let orig_len = u32::from_be_bytes([framed[0], framed[1], framed[2], framed[3]]) as usize;
    if orig_len > MAX_DECOMPRESSED_BYTES as usize || 4 + orig_len > framed.len() {
        return Err("Invalid or corrupted share code frame length.".to_string());
    }
    Ok(framed[4..4 + orig_len].to_vec())
}

// ─── Security Sanitizers (URLs, Icons, Windows Filenames) ──────────────────

/// Strictly allowlists remote icon URLs to Modrinth or CurseForge CDNs.
pub fn sanitize_icon_url(url: Option<&str>) -> Option<String> {
    let raw = url?.trim();
    if (raw.starts_with("https://cdn.modrinth.com/")
        || raw.starts_with("https://media.forgecdn.net/"))
        && !raw.contains("..")
        && raw.len() <= 256
    {
        Some(raw.to_string())
    } else {
        None
    }
}

/// Strictly validates that an API-returned file download URL originates from an official CDN.
pub fn is_allowed_cdn_url(url: &str) -> bool {
    let u = url.trim();
    u.starts_with("https://cdn.modrinth.com/")
        || u.starts_with("https://edge.forgecdn.net/")
        || u.starts_with("https://media.forgecdn.net/")
}

/// Sanitizes an API-returned filename against path traversal (`..`, `/`, `\`),
/// trailing dots/spaces, Windows reserved device stems (`CON`, `NUL`, `AUX`, `COM1`..`9`, `LPT1`..`9`),
/// and enforces expected archive extension (`.jar` for mods, `.zip` for shaders/resourcepacks).
pub fn sanitize_content_filename(raw: &str, category_enum: u8) -> Result<String, String> {
    let base = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace());

    if base.is_empty() || base.contains("..") || base.len() > 200 {
        return Err(format!("Rejected unsafe filename: {:?}", raw));
    }

    // Reject Windows reserved device names on the stem before the first dot
    let stem = base.split('.').next().unwrap_or("").to_ascii_uppercase();
    let is_reserved = matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_reserved {
        return Err(format!("Rejected reserved Windows filename: {}", base));
    }

    let lower = base.to_ascii_lowercase();
    let expected_ext = if category_enum == 0 { ".jar" } else { ".zip" };
    if !lower.ends_with(expected_ext) {
        return Err(format!(
            "Rejected file with unexpected extension for category {} (expected {}): {}",
            category_enum, expected_ext, base
        ));
    }

    Ok(base.to_string())
}

/// Strictly validates a short cloud share code (`VML-XXXX-XXXX` or legacy `VLM-XXXX-XXXX`)
/// before interpolating into any HTTP URL path (prevents path traversal / query injection).
pub fn normalize_cloud_code(raw: &str) -> Option<String> {
    let up = raw.trim().to_ascii_uppercase();
    let bytes = up.as_bytes();
    if bytes.len() != 13 {
        return None;
    }
    if !(up.starts_with("VML-") || up.starts_with("VLM-")) || bytes[8] != b'-' {
        return None;
    }
    let seg1 = &bytes[4..8];
    let seg2 = &bytes[9..13];
    if seg1.iter().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        && seg2.iter().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    {
        Some(up)
    } else {
        None
    }
}

fn is_safe_version_token(s: &str, max_len: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && !s.contains("..")
        && s.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+' | ' ')
        })
}

fn is_safe_id_token(s: &str, max_len: usize) -> bool {
    s.len() <= max_len
        && !s.contains("..")
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
}

/// Canonical trust-boundary validator invoked on EVERY decoded share payload —
/// both offline Base62 (`decode_payload`) and cloud Worker responses (`resolve_code_payload`).
pub fn validate_and_sanitize_payload(payload: &mut ShareCodePayload) -> Result<(), String> {
    if payload.v != 1 {
        return Err(format!(
            "Unsupported share code version (v{}). Please update Vermeil.",
            payload.v
        ));
    }

    payload.n = payload.n.trim().chars().take(64).collect();
    if payload.n.is_empty() {
        payload.n = "Shared Instance".to_string();
    }

    let mc_trimmed = payload.mc.trim().to_string();
    if !is_safe_version_token(&mc_trimmed, 32) {
        return Err("Invalid Minecraft version in share code.".to_string());
    }
    payload.mc = mc_trimmed;

    let loader_norm = payload.l.trim().to_ascii_lowercase();
    if !matches!(
        loader_norm.as_str(),
        "vanilla" | "fabric" | "quilt" | "forge" | "neoforge"
    ) {
        return Err(format!("Unsupported mod loader '{}' in share code.", payload.l));
    }
    payload.l = loader_norm;

    payload.lv = payload.lv.as_deref().and_then(|v| {
        let t = v.trim();
        if !t.is_empty() && is_safe_id_token(t, 48) {
            Some(t.to_string())
        } else {
            None
        }
    });

    payload.ic = sanitize_icon_url(payload.ic.as_deref());

    payload.bp = payload.bp.take().and_then(|BasePackRef(plat, pid, vid, m, s, r)| {
        let valid_plat = plat == "m" || plat == "c";
        let valid_pid = !pid.is_empty()
            && pid.len() <= 32
            && !pid.contains("..")
            && pid
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        let valid_vid = vid.len() <= 32
            && !vid.contains("..")
            && vid.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+')
            });
        if valid_plat && valid_pid && valid_vid {
            Some(BasePackRef(
                plat,
                pid,
                vid,
                m.min(10_000),
                s.min(10_000),
                r.min(10_000),
            ))
        } else {
            None
        }
    });

    if payload.items.len() > MAX_SHARE_ITEMS {
        return Err(format!(
            "Share code exceeds maximum supported item count ({}).",
            MAX_SHARE_ITEMS
        ));
    }

    let old_items = std::mem::take(&mut payload.items);
    let old_meta = std::mem::take(&mut payload.meta);
    let mut seen: HashSet<(u8, String)> = HashSet::with_capacity(old_items.len());
    let mut clean_items = Vec::with_capacity(old_items.len());
    let mut clean_meta = Vec::new();
    let has_meta = !old_meta.is_empty();

    for (idx, ShareItemTuple(src, proj_id, ver_id, cat, enabled)) in old_items.into_iter().enumerate() {
        if src > 1 || cat > 3 {
            continue;
        }
        let pid = proj_id.trim();
        let vid = ver_id.trim();
        if vid.is_empty() || vid.len() > 128 || vid.contains("..") || vid.contains('/') || vid.contains('\\') {
            continue;
        }
        if !pid.is_empty() && !is_safe_id_token(pid, 64) {
            continue;
        }
        let valid_vid = if let Some(fname) = vid.strip_prefix("fn:") {
            !fname.is_empty() && fname.len() <= 120 && !fname.contains("..")
        } else {
            is_safe_id_token(vid, 128)
        };
        if !valid_vid {
            continue;
        }
        if !seen.insert((src, vid.to_string())) {
            continue;
        }
        clean_items.push(ShareItemTuple(src, pid.to_string(), vid.to_string(), cat, enabled));
        if has_meta {
            let m = old_meta.get(idx).cloned().unwrap_or(ShareItemMeta {
                t: None,
                v: None,
                i: None,
            });
            clean_meta.push(ShareItemMeta {
                t: m.t.map(|s| s.trim().chars().take(96).collect()).filter(|s: &String| !s.is_empty()),
                v: m.v.map(|s| s.trim().chars().take(48).collect()).filter(|s: &String| !s.is_empty()),
                i: sanitize_icon_url(m.i.as_deref()),
            });
        }
    }

    payload.items = clean_items;
    payload.meta = clean_meta;
    Ok(())
}

// ─── Encode / Decode Payload (Binary-Packed v2 + JSON v1 Back-Compat) ─────

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CompactHeaderV2 {
    n: String,
    mc: String,
    l: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    lv: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bp: Option<BasePackRef>,
}

fn pack_base62_8(id: &str) -> Option<[u8; 6]> {
    if id.len() != 8 {
        return None;
    }
    let mut val: u64 = 0;
    for &b in id.as_bytes() {
        let digit = match b {
            b'0'..=b'9' => (b - b'0') as u64,
            b'A'..=b'Z' => (b - b'A' + 10) as u64,
            b'a'..=b'z' => (b - b'a' + 36) as u64,
            _ => return None,
        };
        val = val * 62 + digit;
    }
    Some([
        ((val >> 40) & 0xFF) as u8,
        ((val >> 32) & 0xFF) as u8,
        ((val >> 24) & 0xFF) as u8,
        ((val >> 16) & 0xFF) as u8,
        ((val >> 8) & 0xFF) as u8,
        (val & 0xFF) as u8,
    ])
}

fn unpack_base62_8(bytes: &[u8; 6]) -> String {
    let mut val: u64 = ((bytes[0] as u64) << 40)
        | ((bytes[1] as u64) << 32)
        | ((bytes[2] as u64) << 24)
        | ((bytes[3] as u64) << 16)
        | ((bytes[4] as u64) << 8)
        | (bytes[5] as u64);
    let mut chars = [b'0'; 8];
    for i in (0..8).rev() {
        chars[i] = BASE62_ALPHABET[(val % 62) as usize];
        val /= 62;
    }
    std::str::from_utf8(&chars).unwrap_or("").to_string()
}

fn compress_icon_prefix(url: Option<&str>) -> Option<String> {
    let u = sanitize_icon_url(url)?;
    if let Some(rest) = u.strip_prefix("https://cdn.modrinth.com/data/") {
        Some(format!("~m/{}", rest))
    } else if let Some(rest) = u.strip_prefix("https://media.forgecdn.net/avatars/") {
        Some(format!("~c/{}", rest))
    } else {
        Some(u)
    }
}

fn expand_icon_prefix(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    let expanded = if let Some(rest) = s.strip_prefix("~m/") {
        format!("https://cdn.modrinth.com/data/{}", rest)
    } else if let Some(rest) = s.strip_prefix("~c/") {
        format!("https://media.forgecdn.net/avatars/{}", rest)
    } else {
        s.to_string()
    };
    sanitize_icon_url(Some(&expanded))
}

/// Encodes `payload` into compressed Binary v2/v3 bytes (Zlib level 6).
/// Shared canonical encoder for both offline Base62 codes and compact cloud transport.
pub fn encode_binary_compressed(payload: &ShareCodePayload) -> Result<Vec<u8>, String> {
    let header = CompactHeaderV2 {
        n: payload.n.clone(),
        mc: payload.mc.clone(),
        l: payload.l.clone(),
        lv: payload.lv.clone(),
        ic: compress_icon_prefix(payload.ic.as_deref()),
        bp: payload.bp.clone(),
    };
    let header_bytes = serde_json::to_vec(&header)
        .map_err(|e| format!("Failed to serialize share code header: {}", e))?;
    if header_bytes.len() > u16::MAX as usize {
        return Err("Share code header exceeds maximum size.".to_string());
    }

    let mut raw = Vec::with_capacity(3 + header_bytes.len() + payload.items.len() * 6);

    // Use Columnar Sorted Binary v3 (`0x03`) for custom instances with 8+ items to eliminate
    // per-item flag repetition and exploit order-independence (`TopDelta + Low40` + CF `Delta-Varint`).
    if payload.items.len() >= 8 {
        raw.push(0x03);
        raw.extend_from_slice(&(header_bytes.len() as u16).to_be_bytes());
        raw.extend_from_slice(&header_bytes);

        let mut mr_u48s: Vec<[u8; 6]> = Vec::new();
        let mut cf_u32s: Vec<u32> = Vec::new();
        let mut rest_bytes: Vec<u8> = Vec::new();

        for ShareItemTuple(src, _proj_id, ver_id, cat, enabled) in &payload.items {
            if *src == 0 && *cat == 0 && *enabled {
                if let Some(packed6) = pack_base62_8(ver_id) {
                    mr_u48s.push(packed6);
                    continue;
                }
            } else if *src == 1 && *cat == 0 && *enabled {
                if let Ok(fid32) = ver_id.parse::<u32>() {
                    cf_u32s.push(fid32);
                    continue;
                }
            }

            let cat_bits = (*cat & 0b11) << 2;
            let en_bit = if *enabled { 1u8 << 4 } else { 0u8 };
            if *src == 0 {
                if let Some(packed6) = pack_base62_8(ver_id) {
                    rest_bytes.push(en_bit | cat_bits);
                    rest_bytes.extend_from_slice(&packed6);
                    continue;
                }
            } else if *src == 1 {
                if let Ok(fid32) = ver_id.parse::<u32>() {
                    rest_bytes.push(en_bit | cat_bits | 1u8);
                    rest_bytes.extend_from_slice(&fid32.to_be_bytes());
                    continue;
                }
            }
            if ver_id.len() == 40 && ver_id.chars().all(|c| c.is_ascii_hexdigit()) {
                if let Some(sha1_bytes) = decode_hex(ver_id) {
                    let mode = if *src == 1 { 3u8 } else { 2u8 };
                    rest_bytes.push(en_bit | cat_bits | mode);
                    rest_bytes.push(0x80 | 20);
                    rest_bytes.extend_from_slice(&sha1_bytes);
                    continue;
                }
            }
            let mode = if *src == 1 { 3u8 } else { 2u8 };
            let vbytes = ver_id.as_bytes();
            if vbytes.len() <= 127 {
                rest_bytes.push(en_bit | cat_bits | mode);
                rest_bytes.push(vbytes.len() as u8);
                rest_bytes.extend_from_slice(vbytes);
            }
        }

        mr_u48s.sort_unstable();
        cf_u32s.sort_unstable();

        // Column 1: Modrinth sorted Top-Byte Deltas (highly compressible)
        raw.extend_from_slice(&(mr_u48s.len() as u16).to_be_bytes());
        let mut prev_top = 0u8;
        for b6 in &mr_u48s {
            raw.push(b6[0].wrapping_sub(prev_top));
            prev_top = b6[0];
        }

        // Column 2: CurseForge sorted LEB128 Varint Deltas (~2.2 bytes/item)
        raw.extend_from_slice(&(cf_u32s.len() as u16).to_be_bytes());
        let mut prev_cf = 0u32;
        for &fid in &cf_u32s {
            let mut d = fid.wrapping_sub(prev_cf);
            prev_cf = fid;
            while d >= 0x80 {
                raw.push(((d & 0x7F) as u8) | 0x80);
                d >>= 7;
            }
            raw.push(d as u8);
        }

        // Column 3: Modrinth Low-40-Bit tails (5 bytes each) + remaining non-default items
        for b6 in &mr_u48s {
            raw.extend_from_slice(&b6[1..6]);
        }
        raw.extend_from_slice(&rest_bytes);
    } else {
        raw.push(0x02); // Binary v2 wire marker
        raw.extend_from_slice(&(header_bytes.len() as u16).to_be_bytes());
        raw.extend_from_slice(&header_bytes);

        for ShareItemTuple(src, _proj_id, ver_id, cat, enabled) in &payload.items {
            let cat_bits = (*cat & 0b11) << 2;
            let en_bit = if *enabled { 1u8 << 4 } else { 0u8 };

            if *src == 0 {
                if let Some(packed6) = pack_base62_8(ver_id) {
                    raw.push(en_bit | cat_bits);
                    raw.extend_from_slice(&packed6);
                    continue;
                }
            } else if *src == 1 {
                if let Ok(fid32) = ver_id.parse::<u32>() {
                    raw.push(en_bit | cat_bits | 1u8);
                    raw.extend_from_slice(&fid32.to_be_bytes());
                    continue;
                }
            }

            if ver_id.len() == 40 && ver_id.chars().all(|c| c.is_ascii_hexdigit()) {
                if let Some(sha1_bytes) = decode_hex(ver_id) {
                    let mode = if *src == 1 { 3u8 } else { 2u8 };
                    raw.push(en_bit | cat_bits | mode);
                    raw.push(0x80 | 20);
                    raw.extend_from_slice(&sha1_bytes);
                    continue;
                }
            }

            let mode = if *src == 1 { 3u8 } else { 2u8 };
            let vbytes = ver_id.as_bytes();
            if vbytes.len() <= 127 {
                raw.push(en_bit | cat_bits | mode);
                raw.push(vbytes.len() as u8);
                raw.extend_from_slice(vbytes);
            }
        }
    }

    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::new(6));
    encoder
        .write_all(&raw)
        .map_err(|e| format!("Failed to compress share code payload: {}", e))?;
    encoder
        .finish()
        .map_err(|e| format!("Failed to finalize share code compression: {}", e))
}

#[cfg(test)]
pub fn encode_payload(payload: &ShareCodePayload) -> Result<String, String> {
    let compressed = encode_binary_compressed(payload)?;
    Ok(format!("{}{}", SHARE_CODE_PREFIX, base62_encode(&compressed)))
}

/// Decodes Zlib-compressed Binary v2/v3 or legacy JSON bytes with 64 KB decompression
/// bomb protection and canonical trust-boundary validation.
pub fn decode_binary_compressed(compressed: &[u8]) -> Result<ShareCodePayload, String> {
    // Wrap ZlibDecoder in Read::take(65_536) to prevent decompression bombs
    let decoder = ZlibDecoder::new(compressed);
    let mut bounded = decoder.take(MAX_DECOMPRESSED_BYTES + 1);
    let mut decompressed = Vec::new();
    bounded
        .read_to_end(&mut decompressed)
        .map_err(|_| "Invalid or corrupted share code (checksum mismatch).".to_string())?;

    if decompressed.len() as u64 > MAX_DECOMPRESSED_BYTES {
        return Err("Share code payload exceeds 64 KB decompression limit.".to_string());
    }

    let wire_tag = decompressed.first().copied().unwrap_or(0);
    let mut payload: ShareCodePayload = if wire_tag == 0x02 || wire_tag == 0x03 {
        if decompressed.len() < 3 {
            return Err("Truncated share code header.".to_string());
        }
        let header_len = u16::from_be_bytes([decompressed[1], decompressed[2]]) as usize;
        if 3 + header_len > decompressed.len() {
            return Err("Corrupted share code header length.".to_string());
        }
        let header: CompactHeaderV2 = serde_json::from_slice(&decompressed[3..3 + header_len])
            .map_err(|e| format!("Invalid share code header: {}", e))?;

        let mut pos = 3 + header_len;
        let mut items = Vec::new();

        if wire_tag == 0x03 {
            if pos + 2 > decompressed.len() {
                return Err("Truncated v3 Modrinth column count.".to_string());
            }
            let mr_count = u16::from_be_bytes([decompressed[pos], decompressed[pos + 1]]) as usize;
            pos += 2;
            if pos + mr_count > decompressed.len() {
                return Err("Truncated v3 Modrinth top deltas.".to_string());
            }
            let mut mr_tops = Vec::with_capacity(mr_count);
            let mut acc_top = 0u8;
            for i in 0..mr_count {
                acc_top = acc_top.wrapping_add(decompressed[pos + i]);
                mr_tops.push(acc_top);
            }
            pos += mr_count;

            if pos + 2 > decompressed.len() {
                return Err("Truncated v3 CurseForge column count.".to_string());
            }
            let cf_count = u16::from_be_bytes([decompressed[pos], decompressed[pos + 1]]) as usize;
            pos += 2;
            let mut cf_fids = Vec::with_capacity(cf_count);
            let mut acc_cf = 0u32;
            for _ in 0..cf_count {
                let mut delta = 0u32;
                let mut shift = 0u32;
                loop {
                    if pos >= decompressed.len() || shift >= 35 {
                        return Err("Truncated or invalid v3 CurseForge varint.".to_string());
                    }
                    let b = decompressed[pos];
                    pos += 1;
                    delta |= ((b & 0x7F) as u32) << shift;
                    if (b & 0x80) == 0 {
                        break;
                    }
                    shift += 7;
                }
                acc_cf = acc_cf.wrapping_add(delta);
                cf_fids.push(acc_cf);
            }

            if pos + mr_count * 5 > decompressed.len() {
                return Err("Truncated v3 Modrinth low-40 bytes.".to_string());
            }
            for top in mr_tops {
                let b6 = [
                    top,
                    decompressed[pos],
                    decompressed[pos + 1],
                    decompressed[pos + 2],
                    decompressed[pos + 3],
                    decompressed[pos + 4],
                ];
                pos += 5;
                items.push(ShareItemTuple(0, String::new(), unpack_base62_8(&b6), 0, true));
            }
            for fid in cf_fids {
                items.push(ShareItemTuple(1, String::new(), fid.to_string(), 0, true));
            }
        }
        while pos < decompressed.len() {
            let flags = decompressed[pos];
            pos += 1;
            let mode = flags & 0b11;
            let cat = (flags >> 2) & 0b11;
            let enabled = ((flags >> 4) & 1) == 1;

            match mode {
                0 => {
                    if pos + 6 > decompressed.len() {
                        return Err("Truncated Modrinth item in share code.".to_string());
                    }
                    let mut b6 = [0u8; 6];
                    b6.copy_from_slice(&decompressed[pos..pos + 6]);
                    pos += 6;
                    let ver_id = unpack_base62_8(&b6);
                    items.push(ShareItemTuple(0, String::new(), ver_id, cat, enabled));
                }
                1 => {
                    if pos + 4 > decompressed.len() {
                        return Err("Truncated CurseForge item in share code.".to_string());
                    }
                    let fid = u32::from_be_bytes([
                        decompressed[pos],
                        decompressed[pos + 1],
                        decompressed[pos + 2],
                        decompressed[pos + 3],
                    ]);
                    pos += 4;
                    items.push(ShareItemTuple(1, String::new(), fid.to_string(), cat, enabled));
                }
                2 | 3 => {
                    if pos >= decompressed.len() {
                        return Err("Truncated variable item length in share code.".to_string());
                    }
                    let len_byte = decompressed[pos] as usize;
                    pos += 1;

                    // High bit set = raw binary SHA-1 (20 bytes → 40-char hex string)
                    if len_byte & 0x80 != 0 {
                        let slen = len_byte & 0x7F;
                        if pos + slen > decompressed.len() {
                            return Err("Truncated binary SHA-1 in share code.".to_string());
                        }
                        let ver_id = decompressed[pos..pos + slen]
                            .iter()
                            .map(|b| format!("{:02x}", b))
                            .collect::<String>();
                        pos += slen;
                        let src = if mode == 3 { 1u8 } else { 0u8 };
                        items.push(ShareItemTuple(src, String::new(), ver_id, cat, enabled));
                    } else {
                        let slen = len_byte;
                        if pos + slen > decompressed.len() {
                            return Err("Truncated variable item ID in share code.".to_string());
                        }
                        let ver_id = std::str::from_utf8(&decompressed[pos..pos + slen])
                            .map_err(|_| "Invalid UTF-8 in share code item ID.".to_string())?
                            .to_string();
                        pos += slen;
                        let src = if mode == 3 { 1u8 } else { 0u8 };
                        items.push(ShareItemTuple(src, String::new(), ver_id, cat, enabled));
                    }
                }
                _ => unreachable!(),
            }
        }

        ShareCodePayload {
            v: 1,
            n: header.n,
            mc: header.mc,
            l: header.l,
            lv: header.lv,
            ic: expand_icon_prefix(header.ic.as_deref()),
            bp: header.bp,
            items,
            meta: Vec::new(),
        }
    } else {
        serde_json::from_slice(&decompressed)
            .map_err(|e| format!("Invalid share code format: {}", e))?
    };

    validate_and_sanitize_payload(&mut payload)?;
    Ok(payload)
}

/// Decodes a cloud Worker payload body — supports compact `b3:<base64>` TEXT,
/// raw Zlib binary (`application/octet-stream`), and legacy JSON `ShareCodePayload` —
/// and ALWAYS enforces `validate_and_sanitize_payload()` at the trust boundary.
pub fn decode_cloud_payload_bytes(bytes: &[u8]) -> Result<ShareCodePayload, String> {
    if bytes.is_empty() {
        return Err("Share Service returned an empty payload.".to_string());
    }
    if bytes.len() as u64 > MAX_DECOMPRESSED_BYTES {
        return Err("Share code payload exceeds maximum size limit (64 KB).".to_string());
    }

    if let Some(b64_bytes) = bytes.strip_prefix(b"b3:") {
        let b64_str = std::str::from_utf8(b64_bytes)
            .map_err(|_| "Invalid UTF-8 in compact cloud share payload.".to_string())?
            .trim();
        let compressed = base64::engine::general_purpose::STANDARD
            .decode(b64_str)
            .map_err(|_| "Invalid base64 in compact cloud share payload.".to_string())?;
        return decode_binary_compressed(&compressed);
    }

    // Raw Zlib stream (RFC 1950 CMF byte for deflate = 0x78)
    if bytes[0] == 0x78 {
        return decode_binary_compressed(bytes);
    }

    // Legacy JSON payload (or `{"b3":"..."}` wrapper)
    if let Ok(val) = serde_json::from_slice::<serde_json::Value>(bytes) {
        if let Some(b3) = val.get("b3").and_then(|s| s.as_str()) {
            let compressed = base64::engine::general_purpose::STANDARD
                .decode(b3.trim())
                .map_err(|_| "Invalid base64 in wrapped cloud share payload.".to_string())?;
            return decode_binary_compressed(&compressed);
        }
        let mut payload: ShareCodePayload = serde_json::from_value(val)
            .map_err(|e| format!("Failed to parse share code data: {}", e))?;
        validate_and_sanitize_payload(&mut payload)?;
        return Ok(payload);
    }

    Err("Failed to parse share code data from Share Service.".to_string())
}

pub fn decode_payload(code: &str) -> Result<ShareCodePayload, String> {
    let trimmed = code.trim();
    if trimmed.len() > MAX_CODE_CHARS {
        return Err("Share code exceeds maximum allowed length (16 KB).".to_string());
    }

    let body = trimmed
        .strip_prefix("VML1")
        .or_else(|| trimmed.strip_prefix("VLM1"))
        .or_else(|| trimmed.strip_prefix(SHARE_CODE_PREFIX))
        .or_else(|| trimmed.strip_prefix("VLM"))
        .ok_or_else(|| {
            format!(
                "Invalid share code prefix (expected a code starting with '{}...').",
                SHARE_CODE_PREFIX
            )
        })?;

    let compressed = base62_decode(body)?;
    decode_binary_compressed(&compressed)
}

// ─── Public Service Functions (Export, Preview, Import) ───────────────────

/// Exports an existing instance's metadata and content recipe into a `VML1...` share code.
/// Automatically runs a fast hash enrichment check first if any installed mod lacks IDs,
/// upgrades any legacy 40-character SHA-1 `version_id`s to 8-character Modrinth `version_id`s,
fn compute_instance_export_fingerprint(instance_id: &str) -> String {
    let inst_dir = paths::instances_dir().join(instance_id);
    let meta_sig = fs::metadata(inst_dir.join("instance.json"))
        .map(|m| {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            (mtime, m.len())
        })
        .unwrap_or((0, 0));

    let mods_dir = inst_dir.join(".minecraft").join("mods");
    let mods_mtime = fs::metadata(&mods_dir)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    format!("{}:{}:{}", meta_sig.0, meta_sig.1, mods_mtime)
}

async fn hash_file_sha1_cached(file_path: PathBuf) -> Option<String> {
    let meta = fs::metadata(&file_path).ok()?;
    let len = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let key = file_path.to_string_lossy().to_string();

    {
        let cache = FILE_SHA1_CACHE.lock().await;
        if let Some((c_mtime, c_len, hash)) = cache.get(&key) {
            if *c_mtime == mtime && *c_len == len {
                return Some(hash.clone());
            }
        }
    }

    let path_for_task = file_path.clone();
    let hash = tokio::task::spawn_blocking(move || {
        let bytes = fs::read(&path_for_task).ok()?;
        use sha1::Digest;
        Some(format!("{:x}", sha1::Sha1::digest(&bytes)))
    })
    .await
    .ok()??;

    {
        let mut cache = FILE_SHA1_CACHE.lock().await;
        if cache.len() >= 512 {
            cache.clear();
        }
        cache.insert(key, (mtime, len, hash.clone()));
    }
    Some(hash)
}

async fn cache_resolved_payload(code_key: String, payload: ShareCodePayload, ttl_secs: u64) {
    let now = Instant::now();
    let expires_at = now + Duration::from_secs(ttl_secs.max(30));
    let mut cache = RESOLVED_PAYLOAD_CACHE.lock().await;
    cache.retain(|_, (_, exp)| *exp > now);
    if cache.len() >= RESOLVED_CACHE_MAX_ENTRIES {
        if let Some(oldest_key) = cache
            .iter()
            .min_by_key(|(_, (_, exp))| *exp)
            .map(|(k, _)| k.clone())
        {
            cache.remove(&oldest_key);
        }
    }
    cache.insert(code_key, (payload, expires_at));
}

/// Exports an existing instance's metadata and content recipe into a short cloud code
/// (`VML-XXXX-XXXX`) or instant offline blueprint (`VML...`).
///
/// Optimized for near-instant latency:
/// - Repeat clicks on an unchanged instance return in <1 ms from the fingerprint cache.
/// - Modpack-derived instances reuse cached `source_version_id` & `source_icon_url` (0 API calls).
/// - Offline / degraded networks fail fast (1.8s + 30s circuit-breaker) into instant `VML...` codes.
pub async fn export_instance_share_code(instance_id: &str) -> Result<ShareExportResult, String> {
    let fingerprint = compute_instance_export_fingerprint(instance_id);
    let now = Instant::now();
    {
        let cache = EXPORT_RESULT_CACHE.lock().await;
        if let Some(entry) = cache.get(instance_id) {
            if entry.fingerprint == fingerprint
                && entry.expires_at > now + Duration::from_secs(30)
            {
                let remaining = entry.expires_at.saturating_duration_since(now).as_secs();
                let mut res = entry.result.clone();
                if res.is_cloud {
                    res.expires_in_seconds = Some(remaining);
                }
                return Ok(res);
            }
        }
    }

    let mut inst = crate::services::instance_service::get_by_id(instance_id)
        .await
        .map_err(|e| format!("Failed to load instance: {}", e))?;

    // Always filter out managed companion mod jars so they never leak into share codes
    inst.mods
        .retain(|m| !crate::services::companion_mod::is_managed(&m.filename));

    let loader_str = match inst.loader.loader_type {
        LoaderType::Fabric => "fabric",
        LoaderType::Quilt => "quilt",
        LoaderType::Neoforge => "neoforge",
        LoaderType::Forge => "forge",
        LoaderType::Vanilla => "vanilla",
    };

    // Count total installed items by category across the full instance
    let mut total_mods = 0usize;
    let mut total_shaders = 0usize;
    let mut total_rps = 0usize;
    for m in &inst.mods {
        match m.category.as_str() {
            "shader" | "shaders" => total_shaders += 1,
            "resourcepack" | "resourcepacks" => total_rps += 1,
            _ => total_mods += 1,
        }
    }

    // Check if this instance was created from a Modrinth or CurseForge modpack (`source_project_id`).
    // If so, encode BasePackRef (`bp`) using cached `source_version_id` & `source_icon_url` (0 network calls).
    // For legacy modpacks installed before those fields existed, resolve once in parallel and backfill `instance.json`.
    let mut bp_ref: Option<BasePackRef> = None;
    let mut modpack_icon_url: Option<String> = sanitize_icon_url(inst.source_icon_url.as_deref());
    let mut backfill_version_id: Option<String> = None;
    let mut backfill_icon_url: Option<String> = None;

    if let Some(ref pid) = inst.source_project_id {
        if !pid.is_empty() {
            let is_cf = if inst.source_platforms.iter().any(|p| p == "curseforge") {
                true
            } else if inst.source_platforms.iter().any(|p| p == "modrinth") {
                false
            } else {
                pid.chars().all(|c| c.is_ascii_digit())
            };

            let need_icon =
                sanitize_icon_url(inst.icon_custom.as_deref()).is_none() && modpack_icon_url.is_none();

            if !is_cf {
                let mut resolved_ver_id = inst
                    .source_version_id
                    .clone()
                    .unwrap_or_default();

                // Legacy backfill only when exact Modrinth version_id or icon_url wasn't cached yet
                let need_ver_lookup = resolved_ver_id.is_empty();
                if need_ver_lookup || need_icon {
                    let target_v = inst.source_version.clone().unwrap_or_default();
                    let ver_fut = async {
                        if !need_ver_lookup {
                            return None;
                        }
                        // Fast path: if `source_version` is already an 8-char Base62 Modrinth version ID, verify via single-version endpoint
                        if pack_base62_8(&target_v).is_some() {
                            let single_url = format!("https://api.modrinth.com/v2/version/{}", target_v);
                            if let Ok(resp) = crate::util::http::HTTP
                                .get(&single_url)
                                .timeout(Duration::from_secs(PREVIEW_ENRICH_TIMEOUT_SECS))
                                .send()
                                .await
                            {
                                if resp.status().is_success() {
                                    return Some(target_v.clone());
                                }
                            }
                        }
                        let ver_url = format!("https://api.modrinth.com/v2/project/{}/version", pid);
                        let resp = crate::util::http::HTTP
                            .get(&ver_url)
                            .timeout(Duration::from_secs(PREVIEW_ENRICH_TIMEOUT_SECS))
                            .send()
                            .await
                            .ok()?;
                        let versions = resp.json::<Vec<serde_json::Value>>().await.ok()?;
                        let matched_v = versions
                            .iter()
                            .find(|v| {
                                v.get("id").and_then(|s| s.as_str()) == Some(target_v.as_str())
                                    || v.get("version_number").and_then(|s| s.as_str())
                                        == Some(target_v.as_str())
                            })
                            .or_else(|| versions.first())?;
                        matched_v.get("id").and_then(|s| s.as_str()).map(|s| s.to_string())
                    };

                    let icon_fut = async {
                        if !need_icon {
                            return None;
                        }
                        let proj_url = format!("https://api.modrinth.com/v2/project/{}", pid);
                        let resp = crate::util::http::HTTP
                            .get(&proj_url)
                            .timeout(Duration::from_secs(PREVIEW_ENRICH_TIMEOUT_SECS))
                            .send()
                            .await
                            .ok()?;
                        let proj = resp.json::<serde_json::Value>().await.ok()?;
                        proj.get("icon_url")
                            .and_then(|s| s.as_str())
                            .and_then(|u| sanitize_icon_url(Some(u)))
                    };

                    let (fetched_vid, fetched_icon) = tokio::join!(ver_fut, icon_fut);
                    if let Some(vid) = fetched_vid {
                        resolved_ver_id = vid.clone();
                        backfill_version_id = Some(vid);
                    } else if resolved_ver_id.is_empty() {
                        resolved_ver_id = inst.source_version.clone().unwrap_or_default();
                    }
                    if let Some(ic) = fetched_icon {
                        modpack_icon_url = Some(ic.clone());
                        backfill_icon_url = Some(ic);
                    }
                }

                bp_ref = Some(BasePackRef(
                    "m".to_string(),
                    pid.clone(),
                    resolved_ver_id,
                    total_mods,
                    total_shaders,
                    total_rps,
                ));
            } else {
                // CurseForge Modpack
                if need_icon {
                    let api_key = crate::commands::mods::resolve_cf_api_key()
                        .await
                        .unwrap_or_else(|_| crate::commands::mods::DEFAULT_CURSEFORGE_KEY.to_string());
                    let meta = crate::services::curseforge::fetch_project_meta(&api_key, pid).await;
                    if let Some(ic) = sanitize_icon_url(meta.icon_url.as_deref()) {
                        modpack_icon_url = Some(ic.clone());
                        backfill_icon_url = Some(ic);
                    }
                }
                let cf_ver = inst
                    .source_version_id
                    .clone()
                    .or_else(|| inst.source_version.clone())
                    .unwrap_or_default();
                bp_ref = Some(BasePackRef(
                    "c".to_string(),
                    pid.clone(),
                    cf_ver,
                    total_mods,
                    total_shaders,
                    total_rps,
                ));
            }
        }
    }

    // Lazily persist backfilled modpack metadata so future Share clicks cost 0 network calls
    if backfill_version_id.is_some() || backfill_icon_url.is_some() {
        let id_owned = instance_id.to_string();
        let bv = backfill_version_id;
        let bi = backfill_icon_url;
        tokio::spawn(async move {
            let meta_path = paths::instances_dir().join(&id_owned).join("instance.json");
            if let Ok(raw) = fs::read_to_string(&meta_path) {
                if let Ok(mut disk_inst) = serde_json::from_str::<Instance>(&raw) {
                    if disk_inst.source_version_id.is_none() {
                        disk_inst.source_version_id = bv;
                    }
                    if disk_inst.source_icon_url.is_none() {
                        disk_inst.source_icon_url = bi;
                    }
                    if let Ok(pretty) = serde_json::to_string_pretty(&disk_inst) {
                        let _ = paths::atomic_write(&meta_path, pretty.as_bytes());
                    }
                }
            }
        });
    }

    // Determine if the instance has a shareable CDN icon from its base modpack project
    let shareable_icon = sanitize_icon_url(inst.icon_custom.as_deref()).or(modpack_icon_url);

    let minecraft_dir = paths::instances_dir().join(instance_id).join(".minecraft");

    let mut items = Vec::with_capacity(inst.mods.len());
    let mut skipped_local_count = 0usize;
    for m in &inst.mods {
        // If we have a BasePackRef (`bp`) and this mod is an unchanged enabled base-pack entry
        // (`source == "modpack"`), skip duplicating it in `items` (it is covered by `bp`).
        // Manually updated mods overwrite `source` to "modrinth"/"curseforge", so updates are preserved!
        if bp_ref.is_some() && m.enabled && m.source == "modpack" {
            continue;
        }

        // Purely local/custom jars not hosted on Modrinth or CurseForge (empty project_id with
        // empty/local/unmatched SHA-1 version_id) cannot be downloaded by recipients. Skip them
        // instead of emitting an unresolvable raw SHA-1 hash, and report the count to the sender.
        let is_unresolved_local = m.project_id.is_empty()
            && (m.version_id.is_empty()
                || m.source == "local"
                || (m.version_id.len() == 40
                    && m.version_id.chars().all(|c| c.is_ascii_hexdigit())));
        if is_unresolved_local {
            skipped_local_count += 1;
            continue;
        }

        let mut ver_id = m.version_id.clone();

        // For entries with a project_id but missing version_id, compute cached SHA-1 off-thread
        // or fall back to `fn:<filename>`
        if ver_id.is_empty() && !m.filename.is_empty() {
            let subdir = match m.category.as_str() {
                "shader" | "shaders" => "shaderpacks",
                "resourcepack" | "resourcepacks" => "resourcepacks",
                "datapack" | "datapacks" => "datapacks",
                _ => "mods",
            };
            let file_path = minecraft_dir.join(subdir).join(&m.filename);
            if let Some(h) = hash_file_sha1_cached(file_path).await {
                ver_id = h;
            } else {
                ver_id = format!("fn:{}", m.filename.chars().take(120).collect::<String>());
            }
        }

        if ver_id.is_empty() {
            continue;
        }
        let is_cf_numeric = !ver_id.is_empty()
            && ver_id.chars().all(|c| c.is_ascii_digit())
            && (m.project_id.is_empty() || m.project_id.chars().all(|c| c.is_ascii_digit()));
        let source_enum = if m.source == "curseforge" || (m.source != "modrinth" && is_cf_numeric) {
            1u8 // CurseForge
        } else {
            0u8 // Modrinth
        };

        let category_enum = match m.category.as_str() {
            "shader" | "shaders" => 1u8,
            "resourcepack" | "resourcepacks" => 2u8,
            "datapack" | "datapacks" => 3u8,
            _ => 0u8,
        };

        items.push(ShareItemTuple(
            source_enum,
            m.project_id.clone(),
            ver_id,
            category_enum,
            m.enabled,
        ));
    }

    let mut payload = ShareCodePayload {
        v: 1,
        n: inst.name,
        mc: inst.game_version,
        l: loader_str.to_string(),
        lv: inst.loader.version,
        ic: shareable_icon,
        bp: bp_ref,
        items,
        meta: Vec::new(), // Omitted for compact uploads & anti-spoofing; preview resolves authoritative metadata
    };
    validate_and_sanitize_payload(&mut payload)?;

    // Encode once into compact Binary v3 + Zlib (shared by BOTH cloud bin3 POST and offline VML... fallback!)
    let compressed = encode_binary_compressed(&payload)?;

    // Check offline circuit-breaker before attempting network round-trip
    let skip_cloud = {
        let guard = CLOUD_OFFLINE_UNTIL.lock().await;
        guard.map(|until| Instant::now() < until).unwrap_or(false)
    };

    if skip_cloud {
        let offline_code = format!("{}{}", SHARE_CODE_PREFIX, base62_encode(&compressed));
        return Ok(ShareExportResult {
            code: offline_code,
            is_cloud: false,
            expires_in_seconds: None,
            skipped_local_count,
        });
    }

    // Attempt to register compact bin3 payload with Cloudflare Worker for a 13-char code (`VML-XXXX-XXXX`)
    // NOTE: Do NOT use `#[serde(alias = "ttl")]` on `expires_in` — Worker v2 emits both `expires_in` and `ttl`
    // for backward compatibility, and serde treats an alias alongside the primary key as a duplicate field error!
    #[derive(Deserialize)]
    struct CloudflareShareResponse {
        code: String,
        #[serde(default)]
        expires_in: Option<u64>,
        #[serde(default)]
        ttl: Option<u64>,
    }

    let worker_url = format!("{}/v1/share", CLOUDFLARE_SHARE_API);
    let mut req = crate::util::http::HTTP
        .post(&worker_url)
        .header("Content-Type", "application/octet-stream")
        .header("X-Vermeil-Format", "bin3")
        .body(compressed.clone())
        .timeout(Duration::from_millis(EXPORT_CLOUD_TIMEOUT_MS));
    if !VERMEIL_CLIENT_KEY.is_empty() {
        req = req.header("X-Vermeil-Client", VERMEIL_CLIENT_KEY);
    }

    match req.send().await {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(cf_res) = resp.json::<CloudflareShareResponse>().await {
                if let Some(normalized) = normalize_cloud_code(&cf_res.code) {
                    let ttl = cf_res
                        .expires_in
                        .or(cf_res.ttl)
                        .unwrap_or(DEFAULT_CLOUD_TTL_SECS);
                    cache_resolved_payload(normalized.clone(), payload, ttl).await;
                    let result = ShareExportResult {
                        code: normalized,
                        is_cloud: true,
                        expires_in_seconds: Some(ttl),
                        skipped_local_count,
                    };
                    let mut exp_cache = EXPORT_RESULT_CACHE.lock().await;
                    exp_cache.insert(
                        instance_id.to_string(),
                        CachedExport {
                            fingerprint,
                            result: result.clone(),
                            expires_at: Instant::now() + Duration::from_secs(ttl),
                        },
                    );
                    return Ok(result);
                }
            }
            let offline_code = format!("{}{}", SHARE_CODE_PREFIX, base62_encode(&compressed));
            Ok(ShareExportResult {
                code: offline_code,
                is_cloud: false,
                expires_in_seconds: None,
                skipped_local_count,
            })
        }
        Ok(resp) => {
            tracing::warn!(
                "Cloudflare share endpoint returned HTTP {}, falling back to offline VML code",
                resp.status()
            );
            let offline_code = format!("{}{}", SHARE_CODE_PREFIX, base62_encode(&compressed));
            Ok(ShareExportResult {
                code: offline_code,
                is_cloud: false,
                expires_in_seconds: None,
                skipped_local_count,
            })
        }
        Err(e) => {
            tracing::warn!(
                "Could not reach Cloudflare share endpoint ({}), activating {}s offline fast-path",
                e,
                CLOUD_OFFLINE_COOLDOWN_SECS
            );
            {
                let mut guard = CLOUD_OFFLINE_UNTIL.lock().await;
                *guard = Some(Instant::now() + Duration::from_secs(CLOUD_OFFLINE_COOLDOWN_SECS));
            }
            let offline_code = format!("{}{}", SHARE_CODE_PREFIX, base62_encode(&compressed));
            Ok(ShareExportResult {
                code: offline_code,
                is_cloud: false,
                expires_in_seconds: None,
                skipped_local_count,
            })
        }
    }
}

/// Resolves a `ShareCodePayload` from an offline `VML...` code or from the Cloudflare Worker (`VML-XXXX-XXXX`).
/// Both paths strictly enforce `validate_and_sanitize_payload()`.
pub async fn resolve_code_payload(code: &str) -> Result<ShareCodePayload, String> {
    let clean = code.trim();
    if clean.is_empty() {
        return Err("Share code cannot be empty.".to_string());
    }

    // Offline Base62 payloads don't contain dashes and start with VML or VLM (or legacy VML1/VLM1)
    if !clean.contains('-')
        && (clean.starts_with(SHARE_CODE_PREFIX)
            || clean.starts_with("VLM")
            || clean.starts_with("VML1")
            || clean.starts_with("VLM1"))
    {
        return decode_payload(clean);
    }

    // Strictly validate short cloud code before building the request URL
    let normalized = normalize_cloud_code(clean).ok_or_else(|| {
        "Invalid share code format. Expected VML-XXXX-XXXX or an offline VML blueprint.".to_string()
    })?;

    // Check bounded TTL in-memory cache
    {
        let now = Instant::now();
        let cache = RESOLVED_PAYLOAD_CACHE.lock().await;
        if let Some((cached_payload, expires_at)) = cache.get(&normalized) {
            if *expires_at > now {
                return Ok(cached_payload.clone());
            }
        }
    }

    // Short code (VML-XXXX-XXXX) -> fetch from Cloudflare Worker
    let url = format!("{}/v1/share/{}", CLOUDFLARE_SHARE_API, normalized);
    let resp = crate::util::http::HTTP
        .get(&url)
        .header("X-Vermeil-Client", VERMEIL_CLIENT_KEY)
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .map_err(|_| {
            "Could not reach Vermeil Share Service. Check your internet connection, or ask the sender for an offline VML code.".to_string()
        })?;

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("This share code has expired or does not exist.".to_string());
    }

    if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("Too many share code lookups — please wait a few seconds and try again.".to_string());
    }

    if !resp.status().is_success() {
        return Err(format!("Share Service returned HTTP {}", resp.status()));
    }

    let body_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read share code response: {}", e))?;

    let payload = decode_cloud_payload_bytes(&body_bytes)?;
    cache_resolved_payload(normalized, payload.clone(), DEFAULT_CLOUD_TTL_SECS).await;

    Ok(payload)
}

/// Builds a `ShareCodePreview` directly from a parsed `ShareCodePayload`.
pub fn preview_from_payload(payload: &ShareCodePayload) -> ShareCodePreview {
    let (
        is_modpack,
        base_pack_platform,
        base_pack_id,
        mod_count,
        shader_count,
        resourcepack_count,
        datapack_count,
        total_count,
    ) = if let Some(BasePackRef(plat, proj_id, _, bp_mods, bp_shaders, bp_rps)) = &payload.bp {
        let total = bp_mods + bp_shaders + bp_rps;
        let platform_str = if plat == "c" { "CurseForge" } else { "Modrinth" };
        (
            true,
            Some(platform_str.to_string()),
            Some(proj_id.clone()),
            *bp_mods,
            *bp_shaders,
            *bp_rps,
            0,
            total,
        )
    } else {
        let mut m = 0usize;
        let mut s = 0usize;
        let mut r = 0usize;
        let mut d = 0usize;
        for item in &payload.items {
            match item.3 {
                1 => s += 1,
                2 => r += 1,
                3 => d += 1,
                _ => m += 1,
            }
        }
        (false, None, None, m, s, r, d, payload.items.len())
    };

    let items = payload
        .items
        .iter()
        .enumerate()
        .map(|(idx, item)| {
            let cat = match item.3 {
                1 => "shader",
                2 => "resourcepack",
                3 => "datapack",
                _ => "mod",
            };
            let src = match item.0 {
                1 => "CurseForge",
                _ => "Modrinth",
            };
            let meta_entry = payload.meta.get(idx);
            let inline_title = meta_entry.and_then(|m| m.t.clone());
            let inline_version = meta_entry.and_then(|m| m.v.clone());
            let inline_icon = meta_entry.and_then(|m| m.i.clone());

            let display_name = if let Some(t) = inline_title {
                t
            } else if item.2.starts_with("fn:") {
                item.2.trim_start_matches("fn:").to_string()
            } else if !item.1.is_empty() {
                item.1.clone()
            } else {
                item.2.clone()
            };
            SharePreviewItem {
                name: display_name,
                version: inline_version,
                icon_url: inline_icon,
                category: cat.to_string(),
                source: src.to_string(),
                enabled: item.4,
            }
        })
        .collect();

    ShareCodePreview {
        name: payload.n.clone(),
        game_version: payload.mc.clone(),
        loader_type: payload.l.clone(),
        loader_version: payload.lv.clone(),
        icon_url: if is_modpack { payload.ic.clone() } else { None },
        mod_count,
        shader_count,
        resourcepack_count,
        datapack_count,
        total_count,
        is_modpack,
        base_pack_platform,
        base_pack_id,
        offline_partial: false,
        items,
    }
}

#[derive(Debug, Deserialize)]
struct ModrinthBatchProject {
    #[serde(alias = "project_id")]
    id: String,
    #[serde(default)]
    slug: String,
    title: String,
    icon_url: Option<String>,
}

async fn fetch_modrinth_projects_batch(
    project_ids: &[String],
    timeout_secs: u64,
) -> Result<HashMap<String, (String, Option<String>)>, String> {
    let mut map = HashMap::new();
    if project_ids.is_empty() {
        return Ok(map);
    }
    for chunk in project_ids.chunks(80) {
        let ids_json = match serde_json::to_string(chunk) {
            Ok(j) => j,
            Err(_) => continue,
        };
        let url = format!(
            "https://api.modrinth.com/v2/projects?ids={}",
            urlencoding::encode(&ids_json)
        );
        let resp = crate::util::http::HTTP
            .get(&url)
            .timeout(Duration::from_secs(timeout_secs))
            .send()
            .await
            .map_err(|e| format!("Modrinth batch projects failed: {}", e))?;
        if !resp.status().is_success() {
            continue;
        }
        if let Ok(projects) = resp.json::<Vec<ModrinthBatchProject>>().await {
            for p in projects {
                let val = (p.title, sanitize_icon_url(p.icon_url.as_deref()));
                if !p.slug.is_empty() {
                    map.insert(p.slug.clone(), val.clone());
                }
                map.insert(p.id, val);
            }
        }
    }
    Ok(map)
}

/// Offline-first local metadata hydration: scans existing installed `instances/*/instance.json`
/// files to populate titles, versions, and local cached icon paths in <2 ms with 0 network calls.
fn hydrate_preview_from_local_instances(
    items: &mut [SharePreviewItem],
    payload: &ShareCodePayload,
) {
    let inst_root = paths::instances_dir();
    let Ok(rd) = fs::read_dir(&inst_root) else {
        return;
    };

    let mut by_ver: HashMap<String, (Option<String>, Option<String>, Option<String>)> =
        HashMap::new();
    let mut by_proj: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();

    for entry in rd.flatten() {
        let meta_path = entry.path().join("instance.json");
        let Ok(raw) = fs::read_to_string(&meta_path) else {
            continue;
        };
        let Ok(inst) = serde_json::from_str::<Instance>(&raw) else {
            continue;
        };
        for m in inst.mods {
            if m.title.is_none() && m.icon_url.is_none() && m.local_icon_path.is_none() {
                continue;
            }
            let icon = m
                .local_icon_path
                .filter(|p| std::path::Path::new(p).exists())
                .or_else(|| sanitize_icon_url(m.icon_url.as_deref()));
            if !m.version_id.is_empty() {
                by_ver
                    .entry(m.version_id)
                    .or_insert_with(|| (m.title.clone(), m.version_number.clone(), icon.clone()));
            }
            if !m.project_id.is_empty() {
                by_proj.entry(m.project_id).or_insert((m.title, icon));
            }
        }
    }

    if by_ver.is_empty() && by_proj.is_empty() {
        return;
    }

    for (idx, item) in items.iter_mut().enumerate() {
        let Some(raw_tuple) = payload.items.get(idx) else {
            break;
        };
        if let Some((title, ver, icon)) = by_ver.get(&raw_tuple.2) {
            if let Some(t) = title {
                item.name = t.clone();
            }
            if item.version.is_none() {
                if let Some(v) = ver {
                    item.version = Some(v.clone());
                }
            }
            if item.icon_url.is_none() {
                if let Some(ic) = icon {
                    item.icon_url = Some(ic.clone());
                }
            }
        } else if !raw_tuple.1.is_empty() {
            if let Some((title, icon)) = by_proj.get(&raw_tuple.1) {
                if let Some(t) = title {
                    item.name = t.clone();
                }
                if item.icon_url.is_none() {
                    if let Some(ic) = icon {
                        item.icon_url = Some(ic.clone());
                    }
                }
            }
        }
    }
}

/// Enriches preview items in parallel (Modrinth + CurseForge via `tokio::join!`) with a strict
/// 3-second timeout and authoritative anti-spoofing titles. Returns `true` if network enrichment
/// failed/timed out while unresolved CDN IDs remained (`offline_partial`).
async fn enrich_preview_items(items: &mut [SharePreviewItem], payload: &ShareCodePayload) -> bool {
    // Stage 0: Instant offline local hydration from already-installed instances
    hydrate_preview_from_local_instances(items, payload);

    let mut mr_indices: Vec<(usize, String)> = Vec::new();
    let mut cf_indices: Vec<(usize, u64)> = Vec::new();

    for (idx, _item) in items.iter().enumerate() {
        let Some(raw_tuple) = payload.items.get(idx) else {
            break;
        };
        let raw_id = &raw_tuple.2;
        if raw_tuple.0 == 0 {
            if !raw_id.starts_with("fn:") {
                mr_indices.push((idx, raw_id.clone()));
            }
        } else if raw_tuple.0 == 1 {
            if let Ok(fid) = raw_id.parse::<u64>() {
                cf_indices.push((idx, fid));
            }
        }
    }

    // Stage 1: Fetch Modrinth & CurseForge metadata in parallel (bounded 3s per request)
    let mr_fut = async {
        if mr_indices.is_empty() {
            return (
                HashMap::new(),
                HashMap::new(),
                false,
            );
        }
        let ver_ids: Vec<String> = mr_indices.iter().map(|(_, v)| v.clone()).collect();
        let mut net_failed = false;
        let versions_map = match fetch_modrinth_versions_batch_with_timeout(
            &ver_ids,
            PREVIEW_ENRICH_TIMEOUT_SECS,
        )
        .await
        {
            Ok(m) => m,
            Err(_) => {
                net_failed = true;
                HashMap::new()
            }
        };

        let mut proj_ids: HashSet<String> = HashSet::new();
        for v in versions_map.values() {
            if !v.project_id.is_empty() {
                proj_ids.insert(v.project_id.clone());
            }
        }
        for &(idx, ref id) in &mr_indices {
            let raw_proj = &payload.items[idx].1;
            if !raw_proj.is_empty() {
                proj_ids.insert(raw_proj.clone());
            }
            if versions_map.get(id).is_none() {
                proj_ids.insert(id.clone());
            }
        }

        let proj_id_list: Vec<String> = proj_ids.into_iter().collect();
        let projects_map = match fetch_modrinth_projects_batch(
            &proj_id_list,
            PREVIEW_ENRICH_TIMEOUT_SECS,
        )
        .await
        {
            Ok(m) => m,
            Err(_) => {
                net_failed = true;
                HashMap::new()
            }
        };
        (versions_map, projects_map, net_failed)
    };

    let cf_fut = async {
        if cf_indices.is_empty() {
            return (
                HashMap::<u64, CfBatchFileInfo>::new(),
                HashMap::new(),
                false,
            );
        }
        let api_key = crate::commands::mods::resolve_cf_api_key()
            .await
            .unwrap_or_else(|_| crate::commands::mods::DEFAULT_CURSEFORGE_KEY.to_string());
        if api_key.is_empty() {
            return (HashMap::new(), HashMap::new(), false);
        }
        let file_ids: Vec<u64> = cf_indices.iter().map(|(_, fid)| *fid).collect();
        let mut cf_files_map: HashMap<u64, CfBatchFileInfo> = HashMap::with_capacity(file_ids.len());
        let mut net_failed = false;

        for chunk in file_ids.chunks(200) {
            match crate::util::http::HTTP
                .post("https://api.curseforge.com/v1/mods/files")
                .header("x-api-key", &api_key)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .json(&serde_json::json!({ "fileIds": chunk }))
                .timeout(Duration::from_secs(PREVIEW_ENRICH_TIMEOUT_SECS))
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(body) = resp.json::<CfApiResponse<Vec<CfBatchFileInfo>>>().await {
                        for f in body.data {
                            cf_files_map.insert(f.id, f);
                        }
                    }
                }
                Ok(_) => {}
                Err(_) => {
                    net_failed = true;
                }
            }
        }

        let cf_mod_ids: Vec<String> = cf_files_map
            .values()
            .filter(|f| f.mod_id > 0)
            .map(|f| f.mod_id.to_string())
            .collect();

        let cf_projects_map = if !cf_mod_ids.is_empty() {
            tokio::time::timeout(
                Duration::from_secs(PREVIEW_ENRICH_TIMEOUT_SECS),
                crate::services::curseforge::fetch_projects_meta(&api_key, &cf_mod_ids),
            )
            .await
            .unwrap_or_else(|_| {
                net_failed = true;
                HashMap::new()
            })
        } else {
            HashMap::new()
        };

        (cf_files_map, cf_projects_map, net_failed)
    };

    let ((versions_map, projects_map, mr_failed), (cf_files_map, cf_projects_map, cf_failed)) =
        tokio::join!(mr_fut, cf_fut);

    // Apply authoritative Modrinth metadata (always overrides untrusted inline meta to block spoofing)
    for (idx, ver_or_proj_id) in mr_indices {
        if let Some(ver) = versions_map.get(&ver_or_proj_id) {
            if !ver.version_number.is_empty() {
                items[idx].version = Some(ver.version_number.clone());
            }
            if let Some((title, icon)) = projects_map.get(&ver.project_id) {
                items[idx].name = title.clone();
                if let Some(ic) = icon {
                    items[idx].icon_url = Some(ic.clone());
                }
            } else if !ver.name.is_empty() {
                items[idx].name = ver.name.clone();
            }
        } else if let Some((title, icon)) = projects_map
            .get(&ver_or_proj_id)
            .or_else(|| projects_map.get(&payload.items[idx].1))
        {
            items[idx].name = title.clone();
            if let Some(ic) = icon {
                items[idx].icon_url = Some(ic.clone());
            }
        }
    }

    // Apply authoritative CurseForge metadata
    for (idx, fid) in cf_indices {
        if let Some(file_info) = cf_files_map.get(&fid) {
            if let Some(v) = file_info
                .display_name
                .clone()
                .or_else(|| Some(file_info.file_name.clone()))
            {
                items[idx].version = Some(v);
            }
            if let Some(meta) = cf_projects_map.get(&file_info.mod_id.to_string()) {
                if let Some(ref name) = meta.name {
                    items[idx].name = name.clone();
                }
                if let Some(ic) = sanitize_icon_url(meta.icon_url.as_deref()) {
                    items[idx].icon_url = Some(ic);
                }
            }
        }
    }

    let any_unresolved = items.iter().enumerate().any(|(idx, item)| {
        payload
            .items
            .get(idx)
            .map(|t| !t.2.starts_with("fn:") && (item.name == t.2 || item.name == t.1))
            .unwrap_or(false)
    });

    (mr_failed || cf_failed) && any_unresolved
}

/// Decodes and previews a share code (supports Cloudflare `VML-XXXX-XXXX` and offline `VML...`).
pub async fn preview_share_code(code: &str) -> Result<ShareCodePreview, String> {
    let payload = resolve_code_payload(code).await?;
    let mut preview = preview_from_payload(&payload);
    if !preview.items.is_empty() {
        preview.offline_partial = enrich_preview_items(&mut preview.items, &payload).await;
    }
    Ok(preview)
}

/// Batch-fetches Modrinth versions in chunks of 80 IDs (`GET /v2/versions?ids=[...]`),
/// and automatically resolves any legacy 40-character SHA-1 hashes via `POST /v2/version_files`.
async fn fetch_modrinth_versions_batch(
    version_ids: &[String],
) -> Result<HashMap<String, crate::services::modrinth::ModrinthVersion>, String> {
    fetch_modrinth_versions_batch_with_timeout(version_ids, 10).await
}

async fn fetch_modrinth_versions_batch_with_timeout(
    version_ids: &[String],
    timeout_secs: u64,
) -> Result<HashMap<String, crate::services::modrinth::ModrinthVersion>, String> {
    let mut map = HashMap::with_capacity(version_ids.len());
    if version_ids.is_empty() {
        return Ok(map);
    }

    let mut normal_ids: Vec<String> = Vec::new();
    let mut sha1_ids: Vec<String> = Vec::new();

    for id in version_ids {
        if id.starts_with("fn:") {
            continue;
        }
        if id.len() == 40 && id.chars().all(|c| c.is_ascii_hexdigit()) {
            sha1_ids.push(id.clone());
        } else {
            normal_ids.push(id.clone());
        }
    }

    if !sha1_ids.is_empty() {
        if let Ok(Ok(by_hash)) = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            crate::services::modrinth::get_versions_by_hashes(&sha1_ids),
        )
        .await
        {
            for (hash, ver) in by_hash {
                map.insert(hash, ver);
            }
        }
    }

    for chunk in normal_ids.chunks(80) {
        let ids_json = serde_json::to_string(chunk).map_err(|e| e.to_string())?;
        let url = format!(
            "https://api.modrinth.com/v2/versions?ids={}",
            urlencoding::encode(&ids_json)
        );
        let resp = crate::util::http::HTTP
            .get(&url)
            .timeout(Duration::from_secs(timeout_secs))
            .send()
            .await
            .map_err(|e| format!("Modrinth batch versions request failed: {}", e))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(format!("Modrinth batch versions error ({}): {}", status, text));
        }

        let versions: Vec<crate::services::modrinth::ModrinthVersion> = resp
            .json()
            .await
            .map_err(|e| format!("Failed to parse Modrinth batch versions: {}", e))?;

        for v in versions {
            map.insert(v.id.clone(), v);
        }
    }

    Ok(map)
}

#[derive(Debug, Deserialize)]
struct CfApiResponse<T> {
    data: T,
}

#[derive(Debug, Deserialize)]
struct CfBatchFileInfo {
    id: u64,
    #[serde(rename = "modId")]
    mod_id: u64,
    #[serde(rename = "fileName")]
    file_name: String,
    #[serde(rename = "displayName", default)]
    display_name: Option<String>,
    #[serde(rename = "fileLength")]
    file_length: u64,
    #[serde(rename = "downloadUrl")]
    download_url: Option<String>,
    #[serde(default)]
    hashes: Vec<CfBatchHash>,
}

#[derive(Debug, Deserialize)]
struct CfBatchHash {
    value: String,
    algo: u32, // 1 = SHA-1
}

/// Imports a `VML1...` share code, resolving Modrinth and CurseForge batches, routing
/// files to `mods/`, `shaderpacks/`, and `resourcepacks/`, and downloading concurrently.
pub async fn import_share_code(
    code: &str,
    api_key: &str,
    window: Option<tauri::WebviewWindow>,
) -> Result<Instance, String> {
    let payload = resolve_code_payload(code).await?;

    // If this share code is anchored to a Base Modpack (`bp`), install the base modpack first
    // (preserving all `.mrpack`/`.zip` overrides, configs, and scripts), and then apply any delta items.
    let mut base_inst_opt: Option<Instance> = None;
    if let Some(BasePackRef(ref plat, ref proj_id, ref ver_id, _, _, _)) = payload.bp {
        if !proj_id.is_empty() {
            let ver_opt = if ver_id.is_empty() {
                None
            } else {
                Some(ver_id.as_str())
            };
            let mut inst = if plat == "c" {
                crate::services::modpack::install_from_curseforge(
                    proj_id,
                    ver_opt,
                    window.clone(),
                )
                .await?
            } else {
                crate::services::modpack::install_from_modrinth(proj_id, ver_opt, window.clone())
                    .await?
            };
            if !payload.n.is_empty() && inst.name != payload.n {
                inst.name = crate::services::modpack::unique_instance_name(&payload.n)?;
                let inst_json_path = paths::instances_dir().join(&inst.id).join("instance.json");
                if let Ok(pretty) = serde_json::to_string_pretty(&inst) {
                    let _ = fs::write(&inst_json_path, pretty);
                }
            }
            if payload.items.is_empty() {
                return Ok(inst);
            }
            base_inst_opt = Some(inst);
        }
    }

    let loader_type = match payload.l.to_ascii_lowercase().as_str() {
        "fabric" => LoaderType::Fabric,
        "quilt" => LoaderType::Quilt,
        "neoforge" => LoaderType::Neoforge,
        "forge" => LoaderType::Forge,
        _ => LoaderType::Vanilla,
    };

    let (instance_name, instance_id) = if let Some(ref b) = base_inst_opt {
        (b.name.clone(), b.id.clone())
    } else {
        (
            crate::services::modpack::unique_instance_name(&payload.n)?,
            uuid::Uuid::new_v4().to_string(),
        )
    };
    let instance_dir = paths::instances_dir().join(&instance_id);
    let minecraft_dir = instance_dir.join(".minecraft");
    let mods_dir = minecraft_dir.join("mods");
    let shaderpacks_dir = minecraft_dir.join("shaderpacks");
    let resourcepacks_dir = minecraft_dir.join("resourcepacks");
    let datapacks_dir = minecraft_dir.join("datapacks");

    fs::create_dir_all(&mods_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&shaderpacks_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&resourcepacks_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&datapacks_dir).map_err(|e| e.to_string())?;

    // Cache instance icon if a valid CDN URL was provided (only for base modpacks,
    // never borrow an individual mod's icon for a custom creation)
    let cached_icon = if payload.bp.is_some() {
        if let Some(ref ic_url) = payload.ic {
            crate::services::icon_cache::cache_remote_icon(ic_url).await
        } else {
            None
        }
    } else {
        None
    };
    let final_icon = crate::services::icon_cache::persist_instance_icon(cached_icon, &instance_dir);

    let dest_dir_for = |cat: u8| -> &PathBuf {
        match cat {
            1 => &shaderpacks_dir,
            2 => &resourcepacks_dir,
            3 => &datapacks_dir,
            _ => &mods_dir,
        }
    };
    let category_name_for = |cat: u8| -> &'static str {
        match cat {
            1 => "shader",
            2 => "resourcepack",
            3 => "datapack",
            _ => "mod",
        }
    };

    // Partition items into Modrinth (0) and CurseForge (1)
    let mr_items: Vec<&ShareItemTuple> = payload.items.iter().filter(|i| i.0 == 0).collect();
    let cf_items: Vec<&ShareItemTuple> = payload.items.iter().filter(|i| i.0 == 1).collect();

    let mut download_tasks: Vec<DownloadTask> = Vec::with_capacity(payload.items.len());
    let mut mod_entries: Vec<ModEntry> = Vec::with_capacity(payload.items.len());
    let mut blocked_cf: Vec<(String, String, u8)> = Vec::new();

    // 1. Resolve Modrinth items in chunks of 80
    if !mr_items.is_empty() {
        let mr_version_ids: Vec<String> = mr_items.iter().map(|i| i.2.clone()).collect();
        let mr_map = fetch_modrinth_versions_batch(&mr_version_ids).await?;

        for item in mr_items {
            let ShareItemTuple(_src, ref proj_id, ref ver_id, cat_enum, enabled) = *item;
            let version_opt = mr_map.get(ver_id);

            if let Some(version) = version_opt {
                let file_opt = version
                    .files
                    .iter()
                    .find(|f| f.primary)
                    .or_else(|| version.files.first());

                if let Some(file) = file_opt {
                    if !is_allowed_cdn_url(&file.url) {
                        tracing::warn!("Skipped non-allowlisted Modrinth URL: {}", file.url);
                        continue;
                    }
                    let clean_name = match sanitize_content_filename(&file.filename, cat_enum) {
                        Ok(n) => n,
                        Err(e) => {
                            tracing::warn!("{}", e);
                            continue;
                        }
                    };
                    let disk_name = if enabled {
                        clean_name
                    } else {
                        format!("{}.disabled", clean_name)
                    };
                    let dest = dest_dir_for(cat_enum).join(&disk_name);

                    download_tasks.push(DownloadTask {
                        url: file.url.clone(),
                        dest,
                        expected_sha1: file.hashes.sha1.clone(),
                        expected_size: Some(file.size),
                    });

                    mod_entries.push(ModEntry {
                        id: uuid::Uuid::new_v4().to_string(),
                        source: "modrinth".to_string(),
                        project_id: if !version.project_id.is_empty() {
                            version.project_id.clone()
                        } else {
                            proj_id.clone()
                        },
                        version_id: version.id.clone(),
                        filename: disk_name,
                        version_number: Some(version.version_number.clone()),
                        enabled,
                        pinned: false,
                        title: None,
                        icon_url: None,
                        local_icon_path: None,
                        description: None,
                        category: category_name_for(cat_enum).to_string(),
                        author: None,
                        loaders: version.loaders.clone(),
                        game_versions: version.game_versions.clone(),
                    });
                }
            } else {
                // Version ID was yanked/deleted — fallback to latest compatible version for project_id
                let cat_str = category_name_for(cat_enum);
                if let Ok(versions) = crate::services::modrinth::get_project_versions(
                    proj_id,
                    &payload.l,
                    &payload.mc,
                )
                .await
                {
                    if let Some(latest) = versions.first() {
                        if let Some(file) = latest
                            .files
                            .iter()
                            .find(|f| f.primary)
                            .or_else(|| latest.files.first())
                        {
                            if is_allowed_cdn_url(&file.url) {
                                if let Ok(clean_name) =
                                    sanitize_content_filename(&file.filename, cat_enum)
                                {
                                    let disk_name = if enabled {
                                        clean_name
                                    } else {
                                        format!("{}.disabled", clean_name)
                                    };
                                    download_tasks.push(DownloadTask {
                                        url: file.url.clone(),
                                        dest: dest_dir_for(cat_enum).join(&disk_name),
                                        expected_sha1: file.hashes.sha1.clone(),
                                        expected_size: Some(file.size),
                                    });
                                    mod_entries.push(ModEntry {
                                        id: uuid::Uuid::new_v4().to_string(),
                                        source: "modrinth".to_string(),
                                        project_id: proj_id.clone(),
                                        version_id: latest.id.clone(),
                                        filename: disk_name,
                                        version_number: Some(latest.version_number.clone()),
                                        enabled,
                                        pinned: false,
                                        title: None,
                                        icon_url: None,
                                        local_icon_path: None,
                                        description: None,
                                        category: cat_str.to_string(),
                                        author: None,
                                        loaders: latest.loaders.clone(),
                                        game_versions: latest.game_versions.clone(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Resolve CurseForge items in chunks of 200 (with Tier-1 Modrinth SHA-1 cross-resolve)
    if !cf_items.is_empty() {
        if api_key.is_empty() {
            let _ = fs::remove_dir_all(&instance_dir);
            return Err(
                "This share code includes CurseForge mods. Please configure a CurseForge API key in Settings -> Content Sources."
                    .to_string(),
            );
        }

        let file_ids: Vec<u64> = cf_items
            .iter()
            .filter_map(|i| i.2.parse::<u64>().ok())
            .collect();

        let mut cf_info_map: HashMap<u64, CfBatchFileInfo> = HashMap::with_capacity(file_ids.len());
        for chunk in file_ids.chunks(200) {
            let resp = crate::util::http::HTTP
                .post("https://api.curseforge.com/v1/mods/files")
                .header("x-api-key", api_key)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .json(&serde_json::json!({ "fileIds": chunk }))
                .timeout(Duration::from_secs(10))
                .send()
                .await
                .map_err(|e| format!("CurseForge batch files request failed: {}", e))?;

            if resp.status().is_success() {
                if let Ok(body) = resp.json::<CfApiResponse<Vec<CfBatchFileInfo>>>().await {
                    for info in body.data {
                        cf_info_map.insert(info.id, info);
                    }
                }
            }
        }

        struct BlockedCandidate {
            project_id: String,
            file_name: String,
            sha1: Option<String>,
            cat_enum: u8,
            enabled: bool,
        }
        let mut candidates: Vec<BlockedCandidate> = Vec::new();

        for item in cf_items {
            let ShareItemTuple(_src, ref proj_id, ref ver_id, cat_enum, enabled) = *item;
            let fid = match ver_id.parse::<u64>() {
                Ok(n) => n,
                Err(_) => continue,
            };

            if let Some(info) = cf_info_map.get(&fid) {
                let sha1 = info
                    .hashes
                    .iter()
                    .find(|h| h.algo == 1)
                    .map(|h| h.value.clone());

                let resolved_proj_id = if info.mod_id > 0 {
                    info.mod_id.to_string()
                } else {
                    proj_id.clone()
                };

                if let Some(ref url) = info.download_url {
                    if !is_allowed_cdn_url(url) {
                        tracing::warn!("Skipped non-allowlisted CurseForge URL: {}", url);
                        continue;
                    }
                    if let Ok(clean_name) = sanitize_content_filename(&info.file_name, cat_enum) {
                        let disk_name = if enabled {
                            clean_name
                        } else {
                            format!("{}.disabled", clean_name)
                        };
                        download_tasks.push(DownloadTask {
                            url: url.clone(),
                            dest: dest_dir_for(cat_enum).join(&disk_name),
                            expected_sha1: sha1,
                            expected_size: Some(info.file_length),
                        });
                        mod_entries.push(ModEntry {
                            id: uuid::Uuid::new_v4().to_string(),
                            source: "curseforge".to_string(),
                            project_id: resolved_proj_id,
                            version_id: info.id.to_string(),
                            filename: disk_name,
                            version_number: None,
                            enabled,
                            pinned: false,
                            title: None,
                            icon_url: None,
                            local_icon_path: None,
                            description: None,
                            category: category_name_for(cat_enum).to_string(),
                            author: None,
                            loaders: Vec::new(),
                            game_versions: Vec::new(),
                        });
                    }
                } else {
                    // Author disabled third-party distribution on CurseForge (`downloadUrl: null`)
                    candidates.push(BlockedCandidate {
                        project_id: resolved_proj_id,
                        file_name: info.file_name.clone(),
                        sha1,
                        cat_enum,
                        enabled,
                    });
                }
            }
        }

        // Tier-1 Compliant Cross-Source Resolution via Modrinth SHA-1 Lookup
        if !candidates.is_empty() {
            let sha1s: Vec<String> = candidates.iter().filter_map(|c| c.sha1.clone()).collect();
            let mut resolved_idx = HashSet::new();

            if !sha1s.is_empty() {
                if let Ok(hash_map) = crate::services::modrinth::get_versions_by_hashes(&sha1s).await
                {
                    for (idx, cand) in candidates.iter().enumerate() {
                        if let Some(ref sha1) = cand.sha1 {
                            if let Some(ver) = hash_map.get(sha1) {
                                if let Some(file) = ver
                                    .files
                                    .iter()
                                    .find(|f| f.hashes.sha1.as_deref() == Some(sha1))
                                    .or_else(|| ver.files.first())
                                {
                                    if is_allowed_cdn_url(&file.url) {
                                        if let Ok(clean_name) = sanitize_content_filename(
                                            &file.filename,
                                            cand.cat_enum,
                                        ) {
                                            let disk_name = if cand.enabled {
                                                clean_name
                                            } else {
                                                format!("{}.disabled", clean_name)
                                            };
                                            download_tasks.push(DownloadTask {
                                                url: file.url.clone(),
                                                dest: dest_dir_for(cand.cat_enum).join(&disk_name),
                                                expected_sha1: Some(sha1.clone()),
                                                expected_size: Some(file.size),
                                            });
                                            mod_entries.push(ModEntry {
                                                id: uuid::Uuid::new_v4().to_string(),
                                                source: "modrinth".to_string(),
                                                project_id: ver.project_id.clone(),
                                                version_id: ver.id.clone(),
                                                filename: disk_name,
                                                version_number: Some(ver.version_number.clone()),
                                                enabled: cand.enabled,
                                                pinned: false,
                                                title: None,
                                                icon_url: None,
                                                local_icon_path: None,
                                                description: None,
                                                category: category_name_for(cand.cat_enum)
                                                    .to_string(),
                                                author: None,
                                                loaders: ver.loaders.clone(),
                                                game_versions: ver.game_versions.clone(),
                                            });
                                            resolved_idx.insert(idx);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            for (idx, cand) in candidates.into_iter().enumerate() {
                if !resolved_idx.contains(&idx) {
                    blocked_cf.push((cand.project_id, cand.file_name, cand.cat_enum));
                }
            }
        }
    }

    let instance = if let Some(mut base_inst) = base_inst_opt {
        for delta in mod_entries {
            let base_fname = delta
                .filename
                .strip_suffix(".disabled")
                .unwrap_or(&delta.filename);
            if let Some(existing) = base_inst.mods.iter_mut().find(|m| {
                (!delta.project_id.is_empty() && m.project_id == delta.project_id)
                    || m.filename == base_fname
            }) {
                // If the user disabled an entry that came enabled with the base modpack, rename it in its category directory
                if !delta.enabled && existing.enabled {
                    let delta_cat = match delta.category.as_str() {
                        "shader" | "shaders" => 1u8,
                        "resourcepack" | "resourcepacks" => 2u8,
                        "datapack" | "datapacks" => 3u8,
                        _ => 0u8,
                    };
                    let old_path = dest_dir_for(delta_cat).join(&existing.filename);
                    let new_path = dest_dir_for(delta_cat).join(&delta.filename);
                    let _ = fs::rename(&old_path, &new_path);
                    existing.filename = delta.filename.clone();
                    existing.enabled = false;
                    download_tasks.retain(|t| t.dest != new_path);
                } else {
                    *existing = delta;
                }
            } else {
                base_inst.mods.push(delta);
            }
        }
        base_inst
    } else {
        Instance {
            format_version: 1,
            id: instance_id.clone(),
            name: instance_name,
            icon: final_icon,
            icon_custom: None,
            game_version: payload.mc.clone(),
            loader: LoaderConfig {
                loader_type,
                version: payload.lv.clone(),
            },
            java: JavaConfig {
                override_path: None,
                memory_max_mb: 4096,
                memory_min_mb: 512,
                extra_args: Vec::new(),
                adaptive_override: false,
            },
            window: WindowConfig {
                width: 1280,
                height: 720,
            },
            mods: mod_entries,
            last_played: None,
            total_play_seconds: 0,
            created_at: chrono::Utc::now().to_rfc3339(),
            source_project_id: None,
            source_platforms: Vec::new(),
            source_version: Some("VML1 Share Code".to_string()),
            source_version_id: None,
            source_icon_url: None,
            companion_enabled: crate::services::settings_service::load().await.unwrap_or_default().enable_companion_mod,
            companion_version: None,
        }
    };

    let json = serde_json::to_string_pretty(&instance).map_err(|e| e.to_string())?;
    fs::write(instance_dir.join("instance.json"), json).map_err(|e| e.to_string())?;
    if let Some(ref w) = window {
        let _ = w.emit("instance-created", &instance);
    }

    let window_for_blocked = window.clone();
    let window_for_enrich = window.clone();

    if let Err(e) = prepare_with_extras(&instance, download_tasks, None, window.clone()).await {
        tracing::error!(
            "Share code instance import failed, cleaning up {}: {}",
            instance_id,
            e
        );
        let _ = fs::remove_dir_all(&instance_dir);
        if let Some(ref w) = window {
            let _ = w.emit("instance-deleted", &instance_id);
        }
        return Err(e);
    }

    if let Err(e) = crate::services::modpack::revalidate_loader(&instance_id, window).await {
        tracing::warn!("Loader revalidation after share code import failed: {}", e);
    }

    // Surface ManualDownloadModal for any CurseForge-exclusive mods with distribution disabled
    if !blocked_cf.is_empty() && !api_key.is_empty() {
        let ids: Vec<String> = blocked_cf.iter().map(|(id, _, _)| id.clone()).collect();
        let briefs = crate::services::curseforge::fetch_projects_brief(api_key, &ids).await;
        for (proj_id, fname, cat_enum) in blocked_cf {
            let (title, website) = briefs.get(&proj_id).cloned().unwrap_or((None, None));
            crate::services::manual_download::notify(
                window_for_blocked.as_ref(),
                crate::services::manual_download::ManualDownload {
                    kind: category_name_for(cat_enum).to_string(),
                    title: title.unwrap_or_else(|| format!("CurseForge project {}", proj_id)),
                    file_name: Some(fname),
                    url: website,
                    instance_id: Some(instance_id.clone()),
                },
            );
        }
    }

    // Spawn background metadata & icon enrichment (`instance-enriched`)
    let id_for_enrich = instance_id.clone();
    tokio::spawn(async move {
        if let Err(e) =
            crate::services::modpack::enrich_mod_metadata(&id_for_enrich, window_for_enrich).await
        {
            tracing::warn!(
                "Share code metadata enrichment failed for {}: {}",
                id_for_enrich,
                e
            );
        }
    });

    let final_instance = crate::services::instance_service::get_by_id(&instance_id)
        .await
        .unwrap_or(instance);

    Ok(final_instance)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_base62_roundtrip_arbitrary_lengths() {
        for len in [0, 1, 5, 6, 7, 12, 64, 512] {
            let data: Vec<u8> = (0..len).map(|i| ((i * 73 + 19) & 0xFF) as u8).collect();
            let encoded = base62_encode(&data);
            assert!(encoded.chars().all(|c| c.is_ascii_alphanumeric()));
            assert_eq!(encoded.len() % 11, 0);
            let decoded = base62_decode(&encoded).expect("base62_decode should succeed");
            assert_eq!(decoded, data);
        }
    }

    #[tokio::test]
    async fn test_share_code_roundtrip_and_preview() {
        let payload = ShareCodePayload {
            v: 1,
            n: "Tactical Fabric 1.21.1".to_string(),
            mc: "1.21.1".to_string(),
            l: "fabric".to_string(),
            lv: Some("0.16.9".to_string()),
            ic: Some("https://cdn.modrinth.com/data/AANobbMI/icon.png".to_string()),
            bp: None,
            items: vec![
                ShareItemTuple(0, "AANobbMI".to_string(), "v1234567".to_string(), 0, true),
                ShareItemTuple(0, "YL57xq9U".to_string(), "v7654321".to_string(), 1, true),
                ShareItemTuple(1, "238222".to_string(), "5412891".to_string(), 2, false),
            ],
            meta: vec![],
        };

        let code = encode_payload(&payload).expect("encode should succeed");
        assert!(code.starts_with("VML"));
        assert!(code.chars().all(|c| c.is_ascii_alphanumeric()));

        let preview = preview_share_code(&code).await.expect("preview should succeed");
        assert_eq!(preview.name, "Tactical Fabric 1.21.1");
        assert_eq!(preview.game_version, "1.21.1");
        assert_eq!(preview.loader_type, "fabric");
        assert_eq!(preview.mod_count, 1);
        assert_eq!(preview.shader_count, 1);
        assert_eq!(preview.resourcepack_count, 1);
        assert_eq!(preview.total_count, 3);

        let decoded = decode_payload(&code).expect("decode should succeed");
        assert_eq!(decoded.n, payload.n);
        assert_eq!(decoded.mc, payload.mc);
        assert_eq!(decoded.l, payload.l);
        assert_eq!(decoded.lv, payload.lv);
        assert_eq!(decoded.ic, payload.ic);
        assert_eq!(
            decoded.items,
            vec![
                ShareItemTuple(0, String::new(), "v1234567".to_string(), 0, true),
                ShareItemTuple(0, String::new(), "v7654321".to_string(), 1, true),
                ShareItemTuple(1, String::new(), "5412891".to_string(), 2, false),
            ]
        );
    }

    #[test]
    fn test_tampered_share_code_rejected() {
        let payload = ShareCodePayload {
            v: 1,
            n: "Pack".to_string(),
            mc: "1.20.1".to_string(),
            l: "vanilla".to_string(),
            lv: None,
            ic: None,
            bp: None,
            items: vec![],
            meta: vec![],
        };
        let mut code = encode_payload(&payload).unwrap();
        // Flip the last character to corrupt the Zlib Adler32 checksum
        let last = code.pop().unwrap();
        code.push(if last == 'A' { 'B' } else { 'A' });
        assert!(decode_payload(&code).is_err());
    }

    #[test]
    fn test_filename_and_url_sanitizers() {
        assert!(sanitize_content_filename("../../evil.jar", 0).is_ok());
        assert_eq!(
            sanitize_content_filename("../../sodium-0.6.jar", 0).unwrap(),
            "sodium-0.6.jar"
        );
        // Strict category <-> extension enforcement
        assert!(sanitize_content_filename("shader.jar", 1).is_err());
        assert!(sanitize_content_filename("mod.zip", 0).is_err());
        assert!(sanitize_content_filename("complementary.zip", 1).is_ok());
        assert!(sanitize_content_filename("faithful.zip", 2).is_ok());
        assert!(sanitize_content_filename("terralith.zip", 3).is_ok());
        assert!(sanitize_content_filename("CON.jar", 0).is_err());
        assert!(sanitize_content_filename("NUL.zip", 1).is_err());
        assert!(sanitize_content_filename("malware.exe", 0).is_err());
        assert!(is_allowed_cdn_url("https://cdn.modrinth.com/data/123/mod.jar"));
        assert!(!is_allowed_cdn_url("https://evil.example.com/mod.jar"));
        assert!(sanitize_icon_url(Some("https://evil.example.com/icon.png")).is_none());
    }

    #[test]
    fn test_cloud_code_validation_blocks_path_injection() {
        assert_eq!(
            normalize_cloud_code("  vml-a7k9-2p4m ").as_deref(),
            Some("VML-A7K9-2P4M")
        );
        assert!(normalize_cloud_code("../../admin").is_none());
        assert!(normalize_cloud_code("VML-ABCD-EFGH?x=1").is_none());
        assert!(normalize_cloud_code("VML-ABCD-EFG/").is_none());
        assert!(normalize_cloud_code("VML-ABC-DEFG").is_none());
        assert!(normalize_cloud_code("VML-ABCD-EFGH#frag").is_none());
    }

    #[test]
    fn test_cloud_payload_validation_blocks_ssrf_and_dedups() {
        // Malicious raw JSON that might come from a tampered cloud response
        let raw_json = serde_json::json!({
            "v": 1,
            "n": "   Evil Pack   ",
            "mc": "1.21.1",
            "l": "Fabric",
            "lv": "0.16.9",
            "ic": "http://127.0.0.1:8080/ssrf-probe",
            "bp": ["m", "../../etc/passwd", "v1", 5, 0, 0],
            "items": [
                [0, "AANobbMI", "8qcmuwZa", 0, true],
                [0, "AANobbMI", "8qcmuwZa", 0, true],
                [0, "../../evil", "bad/ver", 0, true],
                [0, "dpProj", "dpVer123", 3, true]
            ],
            "meta": [
                { "t": "Fake", "v": "1.0", "i": "https://evil.example.com/pixel.png" }
            ]
        });
        let bytes = serde_json::to_vec(&raw_json).unwrap();
        let payload = decode_cloud_payload_bytes(&bytes).expect("sanitized payload should parse");
        assert_eq!(payload.n, "Evil Pack");
        assert_eq!(payload.l, "fabric");
        assert!(payload.ic.is_none(), "SSRF icon URL must be stripped");
        assert!(payload.bp.is_none(), "Path-traversal BasePackRef must be stripped");
        assert_eq!(payload.items.len(), 2, "Duplicate & path-traversal items must be stripped");
        assert!(payload.meta[0].i.is_none(), "Untrusted meta icon URL must be stripped");

        let preview = preview_from_payload(&payload);
        assert_eq!(preview.mod_count, 1);
        assert_eq!(preview.datapack_count, 1);
        assert_eq!(preview.items[1].category, "datapack");
    }

    #[test]
    fn test_compact_b3_cloud_payload_roundtrip() {
        let payload = ShareCodePayload {
            v: 1,
            n: "Compact Cloud Pack".to_string(),
            mc: "1.21.4".to_string(),
            l: "neoforge".to_string(),
            lv: Some("21.4.80".to_string()),
            ic: Some("https://cdn.modrinth.com/data/AANobbMI/icon.png".to_string()),
            bp: None,
            items: vec![
                ShareItemTuple(0, String::new(), "8qcmuwZa".to_string(), 0, true),
                ShareItemTuple(1, String::new(), "4766090".to_string(), 0, true),
            ],
            meta: vec![],
        };
        let compressed = encode_binary_compressed(&payload).unwrap();
        let wire = format!(
            "b3:{}",
            base64::engine::general_purpose::STANDARD.encode(&compressed)
        );
        let decoded = decode_cloud_payload_bytes(wire.as_bytes()).expect("b3 decode should succeed");
        assert_eq!(decoded.n, "Compact Cloud Pack");
        assert_eq!(decoded.l, "neoforge");
        assert_eq!(decoded.items.len(), 2);
    }

    #[test]
    fn test_invalid_loader_or_mc_rejected() {
        let bad_loader = serde_json::json!({
            "v": 1, "n": "Test", "mc": "1.21.1", "l": "evil-loader", "items": []
        });
        assert!(decode_cloud_payload_bytes(&serde_json::to_vec(&bad_loader).unwrap()).is_err());

        let bad_mc = serde_json::json!({
            "v": 1, "n": "Test", "mc": "../1.21.1", "l": "fabric", "items": []
        });
        assert!(decode_cloud_payload_bytes(&serde_json::to_vec(&bad_mc).unwrap()).is_err());
    }

    #[test]
    fn test_worker_v2_response_with_both_expires_in_and_ttl_parses() {
        #[derive(Deserialize)]
        struct Resp {
            code: String,
            #[serde(default)]
            expires_in: Option<u64>,
            #[serde(default)]
            ttl: Option<u64>,
        }
        let body = r#"{"code":"VML-RBH5-D64L","expires_at":1797647887,"expires_in":900,"ttl":900,"deduplicated":false}"#;
        let parsed: Resp = serde_json::from_str(body).expect("must not fail on both expires_in and ttl");
        assert_eq!(normalize_cloud_code(&parsed.code).as_deref(), Some("VML-RBH5-D64L"));
        assert_eq!(parsed.expires_in.or(parsed.ttl), Some(900));
    }

    #[test]
    fn test_manual_curseforge_numeric_classification_and_350_item_roundtrip() {
        // Simulates a 355-item mixed custom instance (335 Modrinth + 20 CF "manual" numeric IDs + shaders/RPs/datapacks)
        let mut items = Vec::with_capacity(355);
        for i in 0..335u32 {
            let cat = if i < 312 {
                0u8
            } else if i < 332 {
                2u8
            } else if i == 332 {
                1u8
            } else {
                3u8
            };
            let vid = format!("{:08x}", 0x1000_0000u32 + i * 7919);
            items.push(ShareItemTuple(0, String::new(), vid, cat, true));
        }
        for i in 0..20u32 {
            items.push(ShareItemTuple(1, String::new(), format!("{}", 4_800_000 + i * 111_111), 0, true));
        }
        let payload = ShareCodePayload {
            v: 1,
            n: "Better MC Custom Test".to_string(),
            mc: "1.20.1".to_string(),
            l: "fabric".to_string(),
            lv: Some("0.16.9".to_string()),
            ic: None,
            bp: None,
            items: items.clone(),
            meta: vec![],
        };
        let compressed = encode_binary_compressed(&payload).expect("355-item encode must succeed");
        assert!(compressed.len() < 4096, "expected <4KB compressed, got {}", compressed.len());
        let b3_wire = format!(
            "b3:{}",
            base64::engine::general_purpose::STANDARD.encode(&compressed)
        );
        let decoded_cloud = decode_cloud_payload_bytes(b3_wire.as_bytes()).expect("cloud decode");
        let offline = encode_payload(&payload).expect("offline encode");
        let decoded_offline = decode_payload(&offline).expect("offline decode");

        let to_set = |v: &[ShareItemTuple]| -> HashSet<(u8, String, u8, bool)> {
            v.iter().map(|t| (t.0, t.2.clone(), t.3, t.4)).collect()
        };
        assert_eq!(decoded_cloud.items.len(), 355);
        assert_eq!(to_set(&decoded_cloud.items), to_set(&items));
        assert_eq!(to_set(&decoded_offline.items), to_set(&items));
    }

    #[tokio::test]
    async fn test_columnar_v3_custom_instance_roundtrip() {
        let items = vec![
            ShareItemTuple(0, String::new(), "8qcmuwZa".to_string(), 0, true),
            ShareItemTuple(0, String::new(), "W4C08wBC".to_string(), 0, true),
            ShareItemTuple(0, String::new(), "siLE4Dq9".to_string(), 0, true),
            ShareItemTuple(0, String::new(), "c1wkPZ5n".to_string(), 0, true),
            ShareItemTuple(0, String::new(), "3MP9UR23".to_string(), 0, true),
            ShareItemTuple(0, String::new(), "70W6lm7x".to_string(), 0, true),
            ShareItemTuple(1, String::new(), "4766090".to_string(), 0, true),
            ShareItemTuple(1, String::new(), "6531428".to_string(), 0, true),
            ShareItemTuple(1, String::new(), "4711316".to_string(), 0, true),
            ShareItemTuple(0, String::new(), "q6u7sgZG".to_string(), 1, true),
        ];
        let payload = ShareCodePayload {
            v: 1,
            n: "Custom Columnar Pack".to_string(),
            mc: "1.20.1".to_string(),
            l: "forge".to_string(),
            lv: Some("47.4.10".to_string()),
            ic: None,
            bp: None,
            items,
            meta: vec![],
        };
        let code = encode_payload(&payload).expect("v3 encode should succeed");
        let decoded = decode_payload(&code).expect("v3 decode should succeed");
        assert_eq!(decoded.items.len(), 10);
        let preview = preview_share_code(&code).await.expect("v3 preview should succeed");
        assert_eq!(preview.total_count, 10);
        assert_eq!(preview.mod_count, 9);
        assert_eq!(preview.shader_count, 1);
    }

    #[tokio::test]
    #[ignore = "Hits live production Cloudflare Worker; run explicitly with -- --ignored"]
    async fn test_cloudflare_worker_live_resolution() {
        let preview = preview_share_code("VML-LLRA-RJRR").await;
        if let Ok(p) = preview {
            assert_eq!(p.name, "ATM10 Modpack");
            assert_eq!(p.game_version, "1.21.1");
            assert_eq!(p.loader_type, "neoforge");
            assert_eq!(p.mod_count, 1);
        }
    }

    #[tokio::test]
    async fn test_enrich_real_modrinth_version() {
        let payload = ShareCodePayload {
            v: 1,
            n: "Test".to_string(),
            mc: "1.20.1".to_string(),
            l: "fabric".to_string(),
            lv: None,
            ic: None,
            bp: None,
            items: vec![
                ShareItemTuple(0, String::new(), "P7dR8mSH".to_string(), 0, true),
                ShareItemTuple(0, "lhGA9TYQ".to_string(), "37aObfvM".to_string(), 0, true),
            ],
            meta: vec![],
        };
        let mut items = vec![
            SharePreviewItem {
                name: "P7dR8mSH".to_string(),
                version: None,
                icon_url: None,
                category: "mod".to_string(),
                source: "Modrinth".to_string(),
                enabled: true,
            },
            SharePreviewItem {
                name: "37aObfvM".to_string(),
                version: None,
                icon_url: None,
                category: "mod".to_string(),
                source: "Modrinth".to_string(),
                enabled: true,
            },
        ];
        enrich_preview_items(&mut items, &payload).await;
        // If Modrinth API succeeds, assert enriched metadata (may be blocked or throttled by Cloudflare in CI)
        if items[0].name == "Fabric API" {
            assert!(items[0].icon_url.is_some());
            assert_eq!(items[1].name, "Architectury API");
            if let Some(ver) = items[1].version.as_deref() {
                assert_eq!(ver, "4.4.61+fabric");
            }
            assert!(items[1].icon_url.is_some());
        }
    }
}

