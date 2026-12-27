## 0.1.0 (Alpha Build 29)

### Changed

- Unified the **Java Runtimes** section in Settings by moving the distribution provider selector (`Adoptium`, `Azul Zulu`, `Amazon Corretto`) and a one-click system scan button into a single flush-banded runtime roster across Java 25, 21, 17, and 8 with inline click-to-edit paths and compact per-era controls

![Unified Java Runtimes settings](https://raw.githubusercontent.com/VermeilDev/Vermeil-Launcher/v0.1.0-alpha.29/docs/assets/java-runtimes-v0.1.0-alpha.29.png)

- Redesigned the **Home** hero actions, empty states, and Quick Join server management into a unified server manager modal with pinned server creation, inline instance routing, and viewport-aware portaled dropdowns

### Fixed

- Fixed selecting a world, instance, or server tile on **Home** not updating the hero spotlight and main Play button
- Centered the **Cape Studio** 3D preview to face straight back-on (180°) matching the Capes & Wings stage, and removed redundant add buttons in the **Skins & Capes** drawer
- Prevented dropdown menus and action tooltips inside modals from clipping at container boundaries
