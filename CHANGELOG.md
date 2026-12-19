## 0.1.0 (Alpha Build 25)

### Added

- Click-and-drag paint multi-selection in both Browse and Installed modes on the Instance screen (hold left-click and hover across rows to select or deselect)
- Offline local metadata lookup and clear offline preview notice when scanning share codes without an internet connection

### Changed

- Overhauled the Share Code pipeline with compact binary payloads, instant repeat-copy caching, cached modpack version/icon metadata, 15-minute cloud code expiry, and fast offline fallback
- Parallelized Modrinth and CurseForge metadata lookups during Share Code previews so large 300+ mod packs scan in under a second
- Centered the empty Downloads transfer stage with quick navigation actions and ambient voxel embers

### Fixed

- Hardened cloud Share Code resolution with strict payload validation, URL/icon allowlisting, extension checks, and item deduplication matching the offline codec
- Fixed CurseForge mods marked as manual inside modpacks being misclassified as Modrinth during Share Code export
- Fixed unshareable local custom jars showing raw SHA-1 hashes in Share Code previews; local-only jars are now cleanly skipped and reported in the copy toast
- Fixed disabled modpack delta items, datapack category labels, and double-click races on the Share button
- Fixed sluggish Downloads history clearing by batching UI state updates and deferring disk persistence
