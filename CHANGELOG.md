# Changelog

## [Unreleased]

## [0.1.0] - 2026-06-02

### Added
- Initial release
- Automated world creation, system/module installation, and settings configuration via `foundry-config.json`
- Automatic EULA signing using felddy's authenticated session — no browser interaction required on first boot
- Telemetry disabled by default (`telemetry: false` in options.json)
- New User Experience (tutorial) suppressed by default via `core.nue.shownTips` world setting
- Default dnd5e system installation when no config file is provided
- Dev module injection via `/dev-modules/{moduleId}/` volume mount
- Foundry version detected from the installed `package.json` (single source of truth) and written to `world.json` so the world always passes the auto-launch generation check
- Idempotent setup — every step self-guards (license skips if signed, packages skip if present, settings written only when the world is first created); safe to re-run with no marker file
- Stable container hostname (`quicksilvervtt-lite`) so the signed license persists across container restarts
- Version-agnostic image — a single image runs any supported Foundry version, selected at runtime via `FOUNDRY_VERSION` (felddy downloads it); no per-Foundry-version image tags to maintain
- `docker-compose.yml` for standalone use
- `docker-compose.relay.yml` example alongside the Foundry REST API relay
- GitHub Actions workflow to build and publish a single image to `threehats/quicksilvervtt-lite` (`latest` + release version) on version tags
