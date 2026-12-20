## 0.1.0 (Alpha Build 27)

### Added

- Hardened Microsoft and Google Drive token storage with Windows DPAPI application entropy (`enc2:`), Linux OS Secret Service keyring master keys (`aead2:`, with headless `0600` fallback), RAM zeroization on drop, and `[REDACTED]` debug output (existing sessions upgrade automatically with no re-login required)
- Serialized concurrent Microsoft token refreshes and credential vault writes to prevent double-rotation logouts, switched Xbox device keys to atomic writes, moved Google token revocation to the HTTPS POST body (RFC 7009), kept Google access tokens in memory only, and added automatic cleanup when a Google session is revoked (`invalid_grant`)

### Fixed

- Resolved the active Vermeil Companion build version directly from disk and refreshed Overview, Builds, and Library badges immediately after game launch or build changes
- Fixed Library Workspace card button layout, bottom alignment, and theme-matched Companion badge emblems
- Prevented the account delete button tooltip from clipping inside the Accounts scroll list

### Token Storage Architecture (Before vs. After)

```mermaid
flowchart TD
    subgraph Old["Before (Alpha 26)"]
        direction TD
        O1["Windows DPAPI<br/>(no app entropy)"]
        O2["Linux AES-GCM<br/>(machine-id + USER key)"]
        O3["Unserialized Refresh<br/>& Vault Writes"]
        O4["Google Access on Disk<br/>+ URL Query Revoke"]
        O5["Raw Strings in RAM<br/>& Default Debug"]
    end

    subgraph New["After (Alpha 27)"]
        direction TD
        N1["Windows DPAPI v2<br/>(User + App Entropy)"]
        N2["Linux OS Keyring<br/>(Random 256-bit Key)"]
        N3["Single-Flight Refresh<br/>& Atomic Mutex Vault"]
        N4["Google Access RAM-Only<br/>+ POST Revoke (RFC 7009)"]
        N5["Zeroize on Drop<br/>& Redacted Debug Output"]
    end

    O1 --> N1
    O2 --> N2
    O3 --> N3
    O4 --> N4
    O5 --> N5
```
