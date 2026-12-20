// SPDX-FileCopyrightText: 2026 VermeilDev
// SPDX-License-Identifier: GPL-3.0-or-later

//! Credential encryption/decryption and secure vault management.
//!
//! - On Windows: uses DPAPI (`Scope::User`) with domain-separated application entropy (`enc2:`),
//!   with transparent backward-compatible reads for legacy `enc:` blobs.
//! - On Linux: stores a random 256-bit master key (`OsRng`) in the OS Secret Service
//!   (GNOME Keyring / KWallet) to encrypt vaults with AES-256-GCM (`aead2:`), gracefully
//!   falling back to local machine-bound `aead:` (`0o600`) on headless/minimal sessions
//!   where no Secret Service daemon is running.
//! - All vault read-modify-write operations are serialized by a process-wide mutex, sensitive
//!   structs redact tokens in `fmt::Debug`, and plaintext buffers/keys are wiped via `zeroize`.

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

#[cfg(windows)]
use windows_dpapi::{encrypt_data, decrypt_data, Scope};

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use sha2::{Sha256, Digest};

#[cfg(windows)]
const ENC_V1_PREFIX: &str = "enc:";
#[cfg(windows)]
const ENC_V2_PREFIX: &str = "enc2:";
const AEAD_V1_PREFIX: &str = "aead:";
const AEAD_V2_PREFIX: &str = "aead2:";

#[cfg(windows)]
const DPAPI_APP_ENTROPY: &[u8] = b"vermeil-vault-dpapi-v2";

/// Process-wide mutex serializing all `credentials.enc` read-modify-write operations so
/// concurrent auth refreshes or account updates cannot clobber each other.
static VAULT_LOCK: Mutex<()> = Mutex::new(());

/// Dedicated storage model for an account's authentication secrets.
/// Tokens are redacted in `Debug` output and wiped from memory on drop.
#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct AccountCredentials {
    /// Ephemeral Minecraft Services JWT access token (used for game launch and skin management).
    pub access_token: String,
    /// Durable Microsoft OAuth refresh token (used to silently renew the token chain).
    pub refresh_token: Option<String>,
}

impl fmt::Debug for AccountCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccountCredentials")
            .field("access_token", if self.access_token.is_empty() { &"" } else { &"[REDACTED]" })
            .field("refresh_token", &self.refresh_token.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

fn derive_legacy_platform_key() -> Zeroizing<[u8; 32]> {
    let mut hasher = Sha256::new();
    hasher.update(b"vermeil-credential-vault-v1:");
    let machine_id = std::fs::read_to_string("/etc/machine-id")
        .or_else(|_| std::fs::read_to_string("/var/lib/dbus/machine-id"))
        .unwrap_or_else(|_| "vermeil-local-machine".to_string());
    hasher.update(machine_id.trim().as_bytes());
    hasher.update(b":");
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("LOGNAME"))
        .unwrap_or_else(|_| "default_user".to_string());
    hasher.update(user.as_bytes());
    let key: [u8; 32] = hasher.finalize().into();
    Zeroizing::new(key)
}

/// On Linux, retrieve or generate a cryptographically random 256-bit vault master key stored in
/// the desktop OS Secret Service (GNOME Keyring / KWallet). Cached once per process; returns
/// `None` without panicking on headless / minimal WM environments lacking a Secret Service daemon.
#[cfg(target_os = "linux")]
fn get_or_create_linux_keyring_key() -> Option<Zeroizing<[u8; 32]>> {
    use std::sync::OnceLock;
    static CACHED_KEY: OnceLock<Option<Zeroizing<[u8; 32]>>> = OnceLock::new();

    CACHED_KEY
        .get_or_init(|| {
            let entry = match keyring::Entry::new("vermeil-launcher", "credential-vault-master-key") {
                Ok(e) => e,
                Err(e) => {
                    tracing::debug!("Linux Secret Service unavailable ({}); using local fallback key", e);
                    return None;
                }
            };

            match entry.get_password() {
                Ok(b64) => {
                    let b64 = Zeroizing::new(b64);
                    if let Ok(decoded) = BASE64.decode(b64.trim()) {
                        let decoded = Zeroizing::new(decoded);
                        if decoded.len() == 32 {
                            let mut key = [0u8; 32];
                            key.copy_from_slice(&decoded);
                            return Some(Zeroizing::new(key));
                        }
                    }
                    tracing::warn!("Invalid master key format in Linux keyring; falling back to local key");
                    None
                }
                Err(keyring::Error::NoEntry) => {
                    let mut key = Zeroizing::new([0u8; 32]);
                    use rand::RngCore;
                    rand::rng().fill_bytes(&mut *key);
                    let encoded = Zeroizing::new(BASE64.encode(&*key));
                    match entry.set_password(&encoded) {
                        Ok(()) => {
                            tracing::info!("Initialized random 256-bit vault master key in Linux Secret Service");
                            Some(key)
                        }
                        Err(e) => {
                            tracing::debug!("Could not persist master key to Linux Secret Service ({}); using local fallback", e);
                            None
                        }
                    }
                }
                Err(e) => {
                    tracing::debug!("Linux Secret Service lookup failed ({}); using local fallback key", e);
                    None
                }
            }
        })
        .clone()
}

#[cfg(any(test, not(windows)))]
fn encrypt_aead_with_key(plaintext: &str, key: &[u8; 32], prefix: &str) -> Result<String, String> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("AES-GCM key init failed: {}", e))?;

    let mut nonce_bytes = [0u8; 12];
    use rand::RngCore;
    rand::rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from(nonce_bytes);

    let ciphertext = cipher
        .encrypt(&nonce, plaintext.as_bytes())
        .map_err(|e| format!("AES-GCM encrypt failed: {}", e))?;

    let mut combined = Vec::with_capacity(nonce.len() + ciphertext.len());
    combined.extend_from_slice(&nonce);
    combined.extend_from_slice(&ciphertext);

    Ok(format!("{}{}", prefix, BASE64.encode(&combined)))
}

fn decrypt_aead_with_key(b64: &str, key: &[u8; 32]) -> Result<String, String> {
    let data = BASE64.decode(b64).map_err(|e| format!("Base64 decode: {}", e))?;
    if data.len() < 12 + 16 {
        return Err("AEAD payload too short".to_string());
    }

    let (nonce_bytes, ciphertext) = data.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| format!("AES-GCM key init failed: {}", e))?;
    let nonce_arr: [u8; 12] = nonce_bytes
        .try_into()
        .map_err(|_| "Invalid AEAD nonce length".to_string())?;
    let nonce = Nonce::from(nonce_arr);

    let decrypted = Zeroizing::new(
        cipher
            .decrypt(&nonce, ciphertext)
            .map_err(|_| "AES-GCM decryption failed (key mismatch or corrupted data)".to_string())?,
    );

    String::from_utf8(decrypted.to_vec())
        .map_err(|e| format!("UTF-8 decode failed: {}", e))
}

#[cfg(any(test, not(windows)))]
fn encrypt_aead(plaintext: &str) -> Result<String, String> {
    #[cfg(target_os = "linux")]
    if let Some(key) = get_or_create_linux_keyring_key() {
        return encrypt_aead_with_key(plaintext, &key, AEAD_V2_PREFIX);
    }

    let key = derive_legacy_platform_key();
    encrypt_aead_with_key(plaintext, &key, AEAD_V1_PREFIX)
}

fn decrypt_aead(stored: &str) -> Result<String, String> {
    if let Some(b64) = stored.strip_prefix(AEAD_V2_PREFIX) {
        #[cfg(target_os = "linux")]
        {
            let key = get_or_create_linux_keyring_key()
                .ok_or_else(|| "Linux Secret Service master key unavailable for aead2 payload".to_string())?;
            return decrypt_aead_with_key(b64, &key);
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = b64;
            return Err("aead2 payload requires Linux Secret Service master key".to_string());
        }
    }

    if let Some(b64) = stored.strip_prefix(AEAD_V1_PREFIX) {
        let key = derive_legacy_platform_key();
        return decrypt_aead_with_key(b64, &key);
    }

    Ok(stored.to_string())
}

/// Encrypt a plaintext credential string for storage.
/// On Windows: uses DPAPI (`Scope::User`) with application entropy, returning `enc2:<base64>`.
/// On Linux: uses AES-256-GCM with an OS Secret Service random master key (`aead2:<base64>`),
/// falling back to local machine-bound `aead:<base64>` on headless setups.
pub fn encrypt_credential(plaintext: &str) -> Result<String, String> {
    if plaintext.is_empty() || plaintext == "offline" || plaintext == "0" {
        return Ok(plaintext.to_string());
    }

    #[cfg(windows)]
    {
        let encrypted = encrypt_data(plaintext.as_bytes(), Scope::User, Some(DPAPI_APP_ENTROPY))
            .map_err(|e| format!("DPAPI encrypt failed: {}", e))?;
        Ok(format!("{}{}", ENC_V2_PREFIX, BASE64.encode(&encrypted)))
    }

    #[cfg(not(windows))]
    {
        encrypt_aead(plaintext)
    }
}

/// Decrypt a credential string.
/// Transparently handles current (`enc2:`, `aead2:`), legacy (`enc:`, `aead:`), and
/// legacy plaintext values for zero-logout upgrades.
pub fn decrypt_credential(stored: &str) -> Result<String, String> {
    let stored = stored.trim();
    if stored.is_empty() || stored == "offline" || stored == "0" {
        return Ok(stored.to_string());
    }

    #[cfg(windows)]
    {
        if let Some(b64) = stored.strip_prefix(ENC_V2_PREFIX) {
            let encrypted = BASE64
                .decode(b64)
                .map_err(|e| format!("Base64 decode failed: {}", e))?;
            let decrypted = Zeroizing::new(
                decrypt_data(&encrypted, Scope::User, Some(DPAPI_APP_ENTROPY))
                    .map_err(|e| format!("DPAPI v2 decrypt failed: {}", e))?,
            );
            return String::from_utf8(decrypted.to_vec())
                .map_err(|e| format!("UTF-8 decode failed: {}", e));
        }

        if let Some(b64) = stored.strip_prefix(ENC_V1_PREFIX) {
            let encrypted = BASE64
                .decode(b64)
                .map_err(|e| format!("Base64 decode failed: {}", e))?;
            let decrypted = Zeroizing::new(
                decrypt_data(&encrypted, Scope::User, None)
                    .map_err(|e| format!("DPAPI decrypt failed: {}", e))?,
            );
            return String::from_utf8(decrypted.to_vec())
                .map_err(|e| format!("UTF-8 decode failed: {}", e));
        }
    }

    if stored.starts_with(AEAD_V2_PREFIX) || stored.starts_with(AEAD_V1_PREFIX) {
        return decrypt_aead(stored);
    }

    // Plaintext — legacy storage or unencrypted fallback
    Ok(stored.to_string())
}

/// Returns true if the stored blob already uses the latest platform encryption format
/// (used to trigger seamless one-time upgrades from legacy `enc:` / `aead:` blobs).
pub fn is_current_format(stored: &str) -> bool {
    let s = stored.trim();
    #[cfg(windows)]
    {
        s.starts_with(ENC_V2_PREFIX)
    }
    #[cfg(target_os = "linux")]
    {
        if get_or_create_linux_keyring_key().is_some() {
            s.starts_with(AEAD_V2_PREFIX)
        } else {
            s.starts_with(AEAD_V1_PREFIX)
        }
    }
    #[cfg(all(not(windows), not(target_os = "linux")))]
    {
        s.starts_with(AEAD_V1_PREFIX)
    }
}

/// Set restrictive permissions (chmod 600, owner read/write only) on Unix.
/// Safe no-op on non-Unix platforms (where DPAPI or OS ACLs protect user files).
pub fn restrict_file_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.exists() {
            let perms = std::fs::Permissions::from_mode(0o600);
            if let Err(e) = std::fs::set_permissions(path, perms) {
                tracing::warn!("Failed to set 0600 permissions on {}: {}", path.display(), e);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

/// Atomically write data to a file by writing to a temporary sibling file,
/// syncing buffers to physical disk, and renaming to the target path.
/// Guarantees that the destination is never left in a corrupted or half-written state.
pub fn atomic_write(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let tmp_file_name = format!(
        "{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("vault"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = match path.parent() {
        Some(p) => p.join(tmp_file_name),
        None => PathBuf::from(tmp_file_name),
    };

    {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp_path)
                .map_err(|e| format!("Create temp file {}: {}", tmp_path.display(), e))?
        };
        #[cfg(not(unix))]
        let mut file = std::fs::File::create(&tmp_path)
            .map_err(|e| format!("Create temp file {}: {}", tmp_path.display(), e))?;

        file.write_all(data)
            .map_err(|e| format!("Write temp file {}: {}", tmp_path.display(), e))?;
        file.sync_all()
            .map_err(|e| format!("Sync temp file {}: {}", tmp_path.display(), e))?;
    }
    restrict_file_permissions(&tmp_path);

    // On Windows, brief file-locking from antivirus scanners can cause rename to fail. Retry with backoff.
    let mut retries = 0;
    loop {
        match std::fs::rename(&tmp_path, path) {
            Ok(_) => break,
            Err(_) if retries < 4 => {
                retries += 1;
                std::thread::sleep(std::time::Duration::from_millis(25 * retries));
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!("Atomic rename {} -> {} failed: {}", tmp_path.display(), path.display(), e));
            }
        }
    }
    restrict_file_permissions(path);
    Ok(())
}

// ─── CREDENTIAL VAULT (`credentials.enc`) ─────────────────────────────────────

fn credentials_vault_path() -> PathBuf {
    crate::util::paths::data_dir().join("credentials.enc")
}

type VaultMap = HashMap<String, AccountCredentials>;

fn read_vault_from(path: &Path) -> Result<VaultMap, String> {
    if !path.exists() {
        return Ok(HashMap::new());
    }
    restrict_file_permissions(path);
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("Read credentials vault {}: {}", path.display(), e))?;
    if raw.trim().is_empty() {
        return Ok(HashMap::new());
    }
    let decrypted = Zeroizing::new(decrypt_credential(&raw)?);
    let map: VaultMap = serde_json::from_str(&decrypted)
        .map_err(|e| format!("Parse credentials vault: {}", e))?;

    // Transparently upgrade legacy vault encryption format (e.g. enc: -> enc2:, aead: -> aead2:)
    if !is_current_format(&raw) {
        if let Err(e) = write_vault_to(path, &map) {
            tracing::warn!("Could not auto-upgrade credentials vault format: {}", e);
        }
    }

    Ok(map)
}

fn write_vault_to(path: &Path, vault: &VaultMap) -> Result<(), String> {
    let json = Zeroizing::new(
        serde_json::to_string(vault)
            .map_err(|e| format!("Serialize credentials vault: {}", e))?,
    );
    let encrypted = encrypt_credential(&json)?;
    atomic_write(path, encrypted.as_bytes())
}

fn read_vault_locked() -> Result<VaultMap, String> {
    read_vault_from(&credentials_vault_path())
}

fn write_vault_locked(vault: &VaultMap) -> Result<(), String> {
    write_vault_to(&credentials_vault_path(), vault)
}

/// Retrieve authentication secrets for a specific account UUID.
pub fn get_account_credentials(account_id: &str) -> Result<Option<AccountCredentials>, String> {
    let _guard = VAULT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let vault = read_vault_locked()?;
    Ok(vault.get(account_id).cloned())
}

/// Save or update authentication secrets for a specific account UUID in the secure vault.
pub fn save_account_credentials(account_id: &str, creds: &AccountCredentials) -> Result<(), String> {
    let _guard = VAULT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut vault = read_vault_locked()?;
    vault.insert(account_id.to_string(), creds.clone());
    write_vault_locked(&vault)
}

/// Delete credentials for an account from the secure vault.
pub fn delete_account_credentials(account_id: &str) -> Result<(), String> {
    let _guard = VAULT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut vault = read_vault_locked()?;
    if vault.remove(account_id).is_some() {
        write_vault_locked(&vault)?;
    }
    Ok(())
}

/// Wipe all stored credentials (used during complete logout).
pub fn clear_all_credentials() -> Result<(), String> {
    let _guard = VAULT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = credentials_vault_path();
    if path.exists() {
        std::fs::remove_file(&path)
            .map_err(|e| format!("Remove credentials vault {}: {}", path.display(), e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_encrypt_decrypt_roundtrip() {
        let plaintext = "secret_minecraft_token_12345";
        let encrypted = encrypt_credential(plaintext).expect("encryption succeeds");
        assert_ne!(plaintext, encrypted);
        assert!(is_current_format(&encrypted));
        let decrypted = decrypt_credential(&encrypted).expect("decryption succeeds");
        assert_eq!(plaintext, decrypted);
    }

    #[cfg(windows)]
    #[test]
    fn test_legacy_dpapi_v1_decrypts_and_upgrades() {
        let plaintext = "legacy_dpapi_v1_token_xyz";
        let raw_v1 = encrypt_data(plaintext.as_bytes(), Scope::User, None).expect("v1 encrypt");
        let stored_v1 = format!("{}{}", ENC_V1_PREFIX, BASE64.encode(&raw_v1));
        assert!(stored_v1.starts_with(ENC_V1_PREFIX));
        assert!(!is_current_format(&stored_v1));
        assert_eq!(decrypt_credential(&stored_v1).expect("v1 decrypt"), plaintext);
    }

    #[test]
    fn test_offline_and_zero_tokens_unmodified() {
        assert_eq!(encrypt_credential("offline").unwrap(), "offline");
        assert_eq!(encrypt_credential("0").unwrap(), "0");
        assert_eq!(encrypt_credential("").unwrap(), "");
        assert_eq!(decrypt_credential("offline").unwrap(), "offline");
        assert_eq!(decrypt_credential("0").unwrap(), "0");
        assert_eq!(decrypt_credential("").unwrap(), "");
    }

    #[test]
    fn test_debug_redacts_account_credentials() {
        let creds = AccountCredentials {
            access_token: "super_secret_jwt_abc".to_string(),
            refresh_token: Some("super_secret_refresh_xyz".to_string()),
        };
        let dbg = format!("{:?}", creds);
        assert!(!dbg.contains("super_secret_jwt_abc"));
        assert!(!dbg.contains("super_secret_refresh_xyz"));
        assert!(dbg.contains("[REDACTED]"));
    }

    #[test]
    fn test_atomic_write_creates_valid_file() {
        let dir = std::env::temp_dir().join(format!("vermeil_test_{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&dir);
        let target = dir.join("test_file.txt");
        let content = b"hello atomic world";
        atomic_write(&target, content).expect("atomic write succeeds");
        let read = std::fs::read(&target).expect("read file");
        assert_eq!(read, content);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_vault_serialization_and_encryption_roundtrip() {
        let dir = std::env::temp_dir().join(format!("vermeil_test_{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&dir);
        let vault_file = dir.join("test_credentials.enc");

        let mut map = HashMap::new();
        map.insert(
            "account-uuid-1".to_string(),
            AccountCredentials {
                access_token: "mc_access_token_123".to_string(),
                refresh_token: Some("ms_refresh_token_456".to_string()),
            },
        );

        write_vault_to(&vault_file, &map).expect("write vault succeeds");

        // Verify the file on disk is encrypted (starts with enc2:/aead2:/aead:, not plain json)
        let raw_on_disk = std::fs::read_to_string(&vault_file).expect("read vault on disk");
        assert!(is_current_format(&raw_on_disk));
        assert!(!raw_on_disk.contains("mc_access_token_123"));

        // Read and verify round-trip
        let loaded = read_vault_from(&vault_file).expect("read vault succeeds");
        assert_eq!(loaded, map);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_aes_gcm_aead_roundtrip_and_wrong_key_rejected() {
        let secret = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.secret_refresh_token_xyz_12345";
        let encrypted = encrypt_aead(secret).expect("AEAD encryption failed");
        assert!(encrypted.starts_with(AEAD_V1_PREFIX) || encrypted.starts_with(AEAD_V2_PREFIX));
        assert_ne!(encrypted, secret);

        let decrypted = decrypt_aead(&encrypted).expect("AEAD decryption failed");
        assert_eq!(decrypted, secret);

        // Random 256-bit key roundtrip + wrong-key failure check
        let key_a = [0x11u8; 32];
        let key_b = [0x22u8; 32];
        let enc_v2 = encrypt_aead_with_key(secret, &key_a, AEAD_V2_PREFIX).expect("v2 encrypt");
        let b64 = enc_v2.strip_prefix(AEAD_V2_PREFIX).unwrap();
        assert_eq!(decrypt_aead_with_key(b64, &key_a).expect("v2 decrypt"), secret);
        assert!(decrypt_aead_with_key(b64, &key_b).is_err());
    }
}
