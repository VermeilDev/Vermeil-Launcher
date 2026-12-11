## 0.1.0 (Alpha Build 20)

### Added

- Added Minecraft `26.4` companion mod support (Fabric, Quilt, and NeoForge) and synced launcher accent themes with the companion mod while preserving user in-game settings
- Added a 360° spin-swap transition with micro-hop, dynamic floor shadow, and cape flutter when switching skins or capes in the Character Studio

### Changed

- Dropped legacy Minecraft `26.1` (`26.1`–`26.1.2`) and `26.2` companion mod targets (active targets: `1.8.9`, `1.21.11`, `26.3`, `26.4`)
- Added a debounced, cooldown-protected Mojang skin upload queue (`1.4s` debounce, `4s` cooldown) and a `60s` profile cache so rapid skin browsing no longer triggers HTTP `429` rate limits

### Fixed

- Fixed skin switches not updating the Titlebar avatar, Account dropdown, Account screen, and Home player model immediately by parsing Mojang's `POST /skins` response directly and syncing global skin state on click
- Fixed the 3D player model turning invisible when returning to the Skins screen during a Mojang rate limit by falling back to the cached profile and preserving the last known skin
- Fixed skin and custom cape delete/edit tooltips getting clipped or overlapping cards in the horizontal locker strip
