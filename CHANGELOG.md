## 0.1.0 (Alpha Build 24)

### Added

- Weekly playtime tracking on the Account screen with a Monday–Sunday activity chart, live in-game session updates, and monotonic Google Drive sync
- Clickable titlebar Running status pill that jumps directly to the active instance page
- Smooth 180-degree back-view camera orbit when switching to the Capes & Wings tab in Skins
- Shared persistent voxel ember field that keeps particle positions continuous across screens

### Changed

- Unified the Account screen into consistent panels with centered wide-window alignment, horizontal Cloud Sync controls, and bounded multi-account scrolling with search filtering at 6+ profiles
- Replaced the disconnected titlebar account dropdown with an expanding account capsule
- Reworked Cape Studio into a cleaner two-column workbench with in-place 3D texture uploads and cached custom cape decoding to eliminate Skins tab and studio open lag
- Updated the Vermeil Companion inspector to show all published release changelogs

### Fixed

- Patched frontend dependency advisories across `solid-js`, `vite`, `source-map-js`, and `semver`
