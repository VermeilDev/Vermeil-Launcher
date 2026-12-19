## 0.1.0 (Alpha Build 26)

### Changed

- Redesigned Settings with a centered sidebar rail (`Launch & Hardware`, `Game Defaults`, `Storage & Network`, `Appearance`, `Behavior & Sync`, `Keybinds`, and `About`) so window, resolution, memory, GC, and Java defaults are immediately accessible without scrolling
- Organized Game Defaults into focused sub-tabs (`Video`, `Controls & Assist`, `Audio Mixer`, `Per-Instance`) and moved Launcher Window Size into Appearance
- Replaced circular status dots across the titlebar, Downloads, Account, Home, Skins, Library, Setup/Import, and Instance screens with consistent rounded-square indicators (`--radius-dot`)

### Fixed

- Fixed mid-splash window distortion when launching Minecraft maximized by passing `-Dvermeil.startMaximized=true` to Vermeil Companion, polling the window handle every 30ms, and skipping redundant maximize calls if the window is already maximized
