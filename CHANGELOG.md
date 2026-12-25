## 0.1.0 (Alpha Build 28)

### Fixed

- Added automatic fallback across managed Java runtime providers (Eclipse Adoptium, Azul Zulu, Amazon Corretto) when the configured provider is offline or returns HTTP 403/5xx during modpack or instance preparation, storing unpacked runtimes under the actual resolved vendor directory
- Fixed Crafty.gg skin history sync returning HTTP 403 by using the launcher's standard `Vermeil` User-Agent instead of a hardcoded Chrome header
