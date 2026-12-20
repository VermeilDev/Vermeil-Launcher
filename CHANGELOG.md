## 0.1.0 (Alpha Build 27)

### Added

- Hardened Microsoft and Google Drive token storage with Windows DPAPI application entropy (`enc2:`), Linux OS Secret Service keyring master keys (`aead2:`, with headless `0600` fallback), RAM zeroization on drop, and `[REDACTED]` debug output (existing sessions upgrade automatically with no re-login required)
- Serialized concurrent Microsoft token refreshes and credential vault writes to prevent double-rotation logouts, switched Xbox device keys to atomic writes, moved Google token revocation to the HTTPS POST body (RFC 7009), kept Google access tokens in memory only, and added automatic cleanup when a Google session is revoked (`invalid_grant`)

### Fixed

- Resolved the active Vermeil Companion build version directly from disk and refreshed Overview, Builds, and Library badges immediately after game launch or build changes
- Fixed Library Workspace card button layout, bottom alignment, and theme-matched Companion badge emblems
- Prevented the account delete button tooltip from clipping inside the Accounts scroll list

### Token Storage Architecture (Before vs. After)

| Area | Before (Alpha 26) | After (Alpha 27) |
| :--- | :--- | :--- |
| **Windows Encryption** | DPAPI `Scope::User` (no app entropy) | DPAPI v2 (`enc2:`) with domain-separated app entropy (auto-upgrades legacy blobs) |
| **Linux Encryption** | AES-256-GCM derived from `machine-id` + `USER` | Random 256-bit key in OS Secret Service keyring (`aead2:`), with headless `0600` fallback |
| **Vault & Refresh Concurrency** | Unserialized refreshes & vault writes | Single-flight Microsoft refresh lock (`MS_REFRESH_LOCK`) + process-wide atomic vault mutex |
| **Google Cloud Tokens** | Access token persisted on disk + `?token=` URL query revoke | Access token kept in RAM only (50m TTL) + RFC 7009 HTTPS POST-body revocation + `invalid_grant` auto-cleanup |
| **Memory & Log Hygiene** | Plain `String`s in RAM + default `Debug` | `ZeroizeOnDrop` RAM scrubbing + `[REDACTED]` `Debug` formatting |
