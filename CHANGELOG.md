# Changelog

## [Unreleased]

### Added
- **Host-side world backups + asset bloat tracking** — optional `backups` and `bloatTracking` blocks in `foundry-config.json`. When either is enabled a lightweight scheduler runs alongside Foundry (`patches/02-quicksilver-maintenance.sh` → `setup/backup.ts`). Backups `tar` each configured world under `Data/worlds/` to `outputDir` (default `/data/quicksilver-backups`, outside `Data/` so archives are never served over Foundry's static route) on a daily schedule, with a per-world slot-ring retention, gzip/zstd/none compression, an optional full-`Data/` archive, and an optional Discord webhook. Bloat tracking measures each top-level `Data/` directory and world with `du`, recording totals and deltas into a bounded history. Both jobs are safe to run against a live world (a `tar` "file changed while reading" is surfaced as a per-archive warning, not a failure — byte-perfect backups still need the container stopped). Results are written to a versioned, secret-free `Data/quicksilver/status.json` (the contract the foundry-server-to-server module reads to surface backup/bloat state in-world); webhook URLs are kept out of logs and the status file. Covered by `setup/test/backup.test.js` (`npm test`).
- **Multi-world support** — `foundry-config.json` accepts a `worlds` array so one data dir can hold several provisioned worlds. Each entry takes the world fields plus optional per-world `users`/`settings`; top-level `users`/`settings` apply to every world with per-world entries merged on top (per-world wins by user name / setting key). A new `systems` array installs multiple systems (instance-wide, like modules), and each `world.json` records the version of its own system, matched by id. Re-provisioning converges every configured world on every run; duplicate or incomplete world entries fail setup before anything is written. The single-world shape is unchanged and fully backward compatible. The setup-result file bumps to `version: 2`: per-world step groups in `steps.worlds[]` plus `worldIds` and `steps.systems[]`, with the old flat `system`/`world`/`settings`/`users` keys kept as compatibility mirrors of the first entry.
- **Re-provisioning existing worlds** — settings and users are now upserted on every setup run instead of being written only at world creation, so config changes apply to an already-created world. Settings are matched by key (new keys added, changed values updated, unlisted keys untouched; `core.moduleConfiguration` merged per module so in-app-enabled modules survive). Users are matched by name (created if missing, `role`/`password` converged on the config, never deleted); a configured password is only re-applied when it changes in the config — tracked via a fingerprint in `/data/.quicksilver-provision-state.json` — so in-app password changes survive restarts. Unchanged configs are byte-for-byte no-ops.
- **`latest` image tag** — the publish workflow now also tags the highest Foundry major in the build matrix (currently `14`) as `threehats/quicksilvervtt-lite:latest`.
- **Multi-arch images** — `linux/arm64` is built alongside `linux/amd64` (QEMU cross-build in CI), for Apple Silicon and ARM servers; all felddy bases (11–14) and classic-level's N-API prebuilds ship arm64.
- **Machine-readable setup results** — every provisioning run now writes `/data/.quicksilver-setup-result.json` with per-step status (`ok`/`skipped`/`failed` + error details) for EULA signing, system/module installs, dev modules, world creation, settings, and users, plus an overall `success` flag and the detected Foundry version. Written on both success and failure so an orchestrator (e.g. gm-daemon) can verify provisioning without parsing container logs.
- **Docker-secrets support** — every credential env var (`FOUNDRY_USERNAME`, `FOUNDRY_PASSWORD`, `FOUNDRY_ADMIN_KEY`, `FOUNDRY_LICENSE_KEY`, `FOUNDRY_PASSWORD_SALT`, `FOUNDRY_SERVICE_KEY`) now accepts a `*_FILE` variant pointing at a file (standard Docker secrets convention). Implemented in a new entrypoint wrapper that resolves the files and then execs felddy's own entrypoint; felddy's JSON secret at `/run/secrets/config.json` continues to work unchanged.

### Fixed
- **v11/v12 images failed to start** (`exec: "./entrypoint.sh": no such file or directory`): the Dockerfile hardcoded `WORKDIR /home/node` and `USER node`, but older felddy bases (Foundry 11/12) use `/home/foundry` and run as root, so the relative entrypoint never resolved. The runtime stage no longer overrides `USER`/`WORKDIR` (the base's own values are inherited; the `chmod` that forced the root/node dance is replaced by `COPY --chmod`), and the setup patch now resolves felddy's `get_license.js` and the Foundry app dir relative to `$PWD` (the felddy home) instead of a hardcoded `/home/node`, exporting `FOUNDRY_APP_DIR` for the setup script. **Affected published images (`:11`, `:12`) need a republish.**
- **v11/v12 EULA never auto-signed** (world stuck on the license screen): the license-key fetch looked only at `/tmp/cookiejar.json`, but v12-era felddy keeps its cookiejar at a cwd-relative `./cookiejar.json`. The setup patch now tries both locations.

## [0.2.0] - 2026-06-03

### Added
- **User provisioning** via a `users` array in `foundry-config.json` — each entry (`name`, optional `role` defaulting to GM, optional `password`) is written to the world's `users` LevelDB before first launch, so a pre-created GM can be logged in headlessly. Passwords are hashed by calling the installed Foundry's own `auth.createPassword` (version-proof — no hardcoded KDF params), with a `pbkdf2-sha512` fallback if that module can't be loaded. Users without a configured password get the hash of an empty string, so they're joinable with an empty password (Foundry has no separate passwordless join path, and its auto-created default GM stores a literal-empty password it can't authenticate). Like settings, users are only written when the world is first created.

### Changed
- Runtime image no longer carries the setup script's devDependencies (TypeScript, `@types`) — they're pruned after compilation in the builder stage, so only `classic-level` and `unzipper` ship.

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
