# Changelog

## [Unreleased]

## [0.1.0] - 2026-06-02

### Added
- Initial release
- Automated world creation, system/module installation, and settings configuration via `foundry-config.json`
- Automatic EULA signing using felddy's authenticated session — no browser interaction required on first boot
- Telemetry disabled by default via `FOUNDRY_TELEMETRY=false` (works across felddy versions; Foundry treats any non-null value as decided and only strict `true` as enabled)
- New User Experience (tutorial) suppressed by default via `core.nue.shownTips` world setting
- Default dnd5e system installation when no config file is provided
- Dev module injection via `/dev-modules/{moduleId}/` volume mount
- Foundry version detected from the installed `package.json` (single source of truth) and written to `world.json` so the world always passes the auto-launch generation check
- Idempotent setup — every step self-guards (license skips if signed, packages skip if present, settings written only when the world is first created); safe to re-run with no marker file
- Per-Foundry-version images — the felddy base is pinned per Foundry version (`FOUNDRY_VERSION` build arg, a major like `13` or a full build like `13.351`) so the bundled Node.js version matches what each Foundry version expects, avoiding felddy's version-mismatch warning
- `docker-compose.yml` for standalone use
- `docker-compose.relay.yml` example alongside the Foundry REST API relay
- GitHub Actions workflow publishing one image per Foundry major (`11`–`14`) to `threehats/quicksilvervtt-lite`. The exact build is resolved from the felddy major tag at build time, and each image is tagged by major (`13`), full version (`13.351`), and release-pinned variants (`13-1.0.0`, `13.351-1.0.0`) — no hardcoded version numbers to maintain. Triggered by release tags and manual workflow dispatch.
