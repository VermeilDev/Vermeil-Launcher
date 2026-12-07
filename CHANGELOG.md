## 0.1.0 (Alpha Build 18 — Unreleased)

### Added

- Added a live right-hand **Mod Inspector** panel with pinned **Overview** and **Versions / Builds** tabs on the Instance screen so mods, shaders, resource packs, datapacks, local files, and the Vermeil Companion Mod can be inspected, toggled, updated, or switched in place without popup modals
- Added pagination for Favorites mode matching Installed and Browse modes

### Changed

- Overhauled the Instance screen with a slim unified top navigation bar, a scannable Content Ledger with inline toggle switches, an embedded Modrinth/CurseForge source toggle inside the search bar, and flush-bottom clearance for the centered Pagination Dock
- Reworked the Instance **Files** tab into a structured file explorer ledger with clickable `.minecraft` breadcrumbs, inline search filtering, folder-first sorting, and file type/size/date columns
- Reworked Instance **Settings** into a clean centered document stack with balanced lifecycle controls and zero leftover left-accent borders

### Preview

<p align="center">
  <img src="https://raw.githubusercontent.com/VermeilDev/VermeilDev/main/assets/history/10-vermeil-v0.1.0-alpha.18-instance.jpg" alt="Instance Workbench" width="760" />
</p>

---

## 0.1.0 (Alpha Build 17)

### Changed

- Overhauled the launcher UI across Home, Library, Skins, Downloads, Custom Setup, Import Instance, Account, Settings, modals, and the boot splash
- Redesigned Home into a two-stage full-viewport console with a 3D character launch stage, split-cassette recent world/server switcher, and exact-fit landscape Minecraft news deck
- Reworked Downloads into a transfer manager with instant search, flat category filters, conditional active/queue panel, and a 5-column structured transfer ledger
- Reworked Custom Setup and Import Instance into flush-bottom two-column workbenches with a 5-up loader strip and an internally scrolling Share Code mod inspector
- Refined the 6 launcher themes (Aurora, Jade, Ember, Graphite, Abyss, Amethyst) and smoked-glass floating dock with mechanical keycaps and a clipped center action glint
- Prefetched lazy screen chunks during idle time, added in-memory IPC read caching and request deduplication, and simplified route-level CSS for faster screen transitions

### Fixed

- Raised the titlebar stacking layer so the account dropdown always renders above screen headers and modal backdrops
- Eliminated 8-bit gradient banding on 3D character and skin stages and fixed rounded-corner highlight thinning on hovered and selected cards

### Documentation

- Updated [UI.md](docs/UI.md), [DEVELOPMENT.md](docs/DEVELOPMENT.md), and [README.md](README.md) with the revised design tokens, layout patterns, and theme roster

### Preview

| Home | Library |
| :---: | :---: |
| ![Home](https://raw.githubusercontent.com/VermeilDev/VermeilDev/main/assets/history/09-vermeil-v0.1.0-alpha.17-home.jpg) | ![Library](https://raw.githubusercontent.com/VermeilDev/VermeilDev/main/assets/history/09-vermeil-v0.1.0-alpha.17-library.jpg) |

| Create Instance | Skins & Capes |
| :---: | :---: |
| ![Create Instance](https://raw.githubusercontent.com/VermeilDev/VermeilDev/main/assets/history/09-vermeil-v0.1.0-alpha.17-create.png) | ![Skins & Capes](https://raw.githubusercontent.com/VermeilDev/VermeilDev/main/assets/history/09-vermeil-v0.1.0-alpha.17-skins.png) |

<p align="center">
  <img src="https://raw.githubusercontent.com/VermeilDev/VermeilDev/main/assets/history/09-vermeil-v0.1.0-alpha.17-settings.jpg" alt="Settings" width="760" />
</p>
