## 0.1.0 (Alpha Build 19)

### Added

- Added the centered **Spotlight Quick Switch Palette** (`Ctrl+P`) with instant instance search, unlimited pinned favorites (`1–9` direct-jump hotkeys), keyboard navigation (`↑↓`, `Enter` to open, `Shift+Enter` to play/stop), 1-click pin/unpin toggling, and direct Play/Stop actions
- Added automatic **running-session re-attach**: if Vermeil is closed while Minecraft is still running, reopening Vermeil detects the live JVM process, restores the Stop button, Discord Rich Presence, and log target, and continues tracking playtime and `options.txt` changes until the game exits

### Changed

- Removed the 6-pin limit and replaced the old dock pin strip and pin manager modal with direct 1-click pinning on Library cards, the Instance header, and the Spotlight palette
- Cleaned up the Library screen by removing empty `Pin instance` and `New instance` placeholder cards and hiding the `Other Instances` shelf when all instances are pinned
- Unified the `24×24px` dot-matrix backdrop across every screen (pixel-locked to the viewport with zero shift between routes) and added subtle ambient particles behind spacious screens (Library, Create Instance, Account)
- Replaced the animated cloud icon with the official Google Drive mark on Account and clarified instance directory wording on the Create screens

### Fixed

- Fixed 3D player model mouse tracking freezing while a Minecraft instance is running — rendering now pauses only when the launcher is hidden or unfocused during gameplay
- Fixed running-instance Stop badges disappearing on Library cards and the Quick Switch palette when navigating away from the running instance's screen

### Preview

<p align="center">
  <img src="https://raw.githubusercontent.com/VermeilDev/VermeilDev/main/assets/history/11-vermeil-v0.1.0-alpha.19-quick-switch.jpg" alt="Spotlight Quick Switch Palette" width="760" />
</p>
