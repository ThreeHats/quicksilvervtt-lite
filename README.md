# quicksilvervtt-lite

A Docker image for running [FoundryVTT](https://foundryvtt.com/) with fully automated setup — world creation, system and module installation, settings configuration, and EULA signing. No browser interaction required on first boot.

Built on top of [felddy/foundryvtt](https://github.com/felddy/foundryvtt-docker), which handles the Foundry download.

## Quick Start

```bash
cp .env.example .env
# Fill in your Foundry credentials and admin key
docker compose up -d
```

Foundry will be available at `http://localhost:30000` and boots directly into the configured world.

On first startup the setup script automatically:
1. Signs the software license so there's no EULA click — when a license key is available (see [First-run license and EULA](#first-run-license-and-eula))
2. Downloads and installs the configured system(s)
3. Downloads and installs any configured modules
4. Copies any dev modules from `/dev-modules/`
5. Creates the configured world (or worlds — see [Multiple worlds](#multiple-worlds))
6. Writes the configured users and settings to each world database

Setup re-runs on every start and converges the world(s) on the config (see [Re-provisioning](#re-provisioning) below); when nothing changed it is a no-op.

## First-run license and EULA

The image can accept Foundry's license agreement for you, so the server boots straight into your world with no browser click. Automated signing needs your **license key** available inside the container as `FOUNDRY_LICENSE_KEY` — which happens one of two ways:

- **Login credentials (recommended).** Set `FOUNDRY_USERNAME` + `FOUNDRY_PASSWORD` (the Quick Start `.env` does exactly this). felddy logs into your Foundry account to download the software, and quicksilver reads your license key from that same authenticated session — you never have to copy the key anywhere.
- **License key directly.** Set `FOUNDRY_LICENSE_KEY` (or `FOUNDRY_LICENSE_KEY_FILE` for a Docker secret) to the 24-character key from your account's [Purchased Software Licenses](https://foundryvtt.com/me/licenses) page. Pair this with felddy's **presigned download URL** (`FOUNDRY_RELEASE_URL`, the timed link on that same page) when you'd rather not put your account password in the container at all.

If neither is present, you'll see this in the logs on first boot:

```
[quicksilver] FOUNDRY_LICENSE_KEY not set, skipping auto-sign (EULA click required on first run)
```

That is **not an error**. Foundry simply boots to the license page; accept the EULA once in the browser and it's remembered. Everything else (world/system/module provisioning) still runs. Note that `FOUNDRY_RELEASE_URL` on its own lets felddy *download* Foundry but does not carry your license key, so pair it with `FOUNDRY_LICENSE_KEY` for hands-off signing.

## Configuration

### `.env`

Copy `.env.example` to `.env` and fill in your details. The compose file picks it up automatically.

```env
FOUNDRY_USERNAME=you@example.com
FOUNDRY_PASSWORD=yourpassword
FOUNDRY_ADMIN_KEY=changeme

FOUNDRY_WORLD=my-world
FOUNDRY_VERSION=13.351
FOUNDRY_PORT=30000
```

### `foundry-config.json` (optional)

Without a config file, the image creates a world named after `FOUNDRY_WORLD` using dnd5e (version matched to the Foundry major version). To customise, mount a config file at `/foundry-config.json`:

```json
{
  "world": {
    "id": "my-world",
    "title": "My World",
    "system": "dnd5e"
  },
  "system": {
    "manifest": "https://github.com/foundryvtt/dnd5e/releases/download/release-5.0.4/system.json"
  },
  "modules": [
    { "manifest": "https://example.com/some-module/module.json" }
  ],
  "users": [
    { "name": "Gamemaster", "role": 4, "password": "changeme" }
  ],
  "settings": {
    "core.moduleConfiguration": { "some-module": true },
    "some-module.someKey": "some-value"
  }
}
```

Uncomment the volume mount in `docker-compose.yml` to use it.

**`users`** (optional): pre-creates world users before first launch — useful for headless/automated logins. Each entry takes `name`, `role` (1=player, 2=trusted, 3=assistant GM, 4=GM; default 4), and an optional `password`. Passwords are hashed using the installed Foundry's own scheme. Omit `password` to make the user joinable with an **empty** password.

> For headless/automated logins, always define the GM here. Foundry's auto-created default Gamemaster (when no `users` entry is given) stores a literal-empty password that Foundry cannot authenticate at all — so it can't be logged into programmatically.

#### Multiple worlds

One data dir can hold several provisioned worlds: replace the single `world` object with a `worlds` array. Each entry takes the same world fields plus optional per-world `users` and `settings`; top-level `users`/`settings` apply to **every** world, with the per-world entries merged on top (per-world wins on the same user name or setting key). Systems and modules are always installed instance-wide (`Data/systems`/`Data/modules` are shared by all worlds); to install more than one system, use the `systems` array:

```json
{
  "worlds": [
    {
      "id": "world-alpha",
      "title": "World Alpha",
      "system": "dnd5e",
      "settings": { "alpha-module.someKey": true }
    },
    {
      "id": "world-beta",
      "title": "World Beta",
      "system": "pf2e",
      "users": [ { "name": "BetaGM", "role": 4, "password": "changeme" } ]
    }
  ],
  "systems": [
    { "manifest": "https://github.com/foundryvtt/dnd5e/releases/download/release-5.0.4/system.json" },
    { "manifest": "https://github.com/foundryvtt/pf2e/releases/latest/download/system.json" }
  ],
  "modules": [
    { "manifest": "https://example.com/some-module/module.json" }
  ],
  "users": [
    { "name": "Gamemaster", "role": 4, "password": "changeme" }
  ],
  "settings": { "core.nue.shownTips": true }
}
```

Notes:

- The single-world shape (`world` + top-level `system`/`users`/`settings`) keeps working unchanged; `worlds` takes precedence when both are present. `system` and `systems` can be combined (they are concatenated).
- Each world's `world.json` records the version of *its* system (matched by system id from the installed manifest). This metadata (`coreVersion`/`compatibility`/`systemVersion`) is written once when the world is first created and is not reconciled on later runs.
- World ids must be unique and every entry needs an `id`; `title`/`system` are needed only to **create** a world, so an entry that just layers `users`/`settings` onto an [imported](#importing-an-existing-world) world needs only its `id`. Violations fail setup before anything is written.
- Foundry still auto-launches only one world: whichever id `FOUNDRY_WORLD` names. The others are provisioned and selectable from the Setup screen (or launched by an orchestrator).
- [Re-provisioning](#re-provisioning) applies per world — every world in the array is converged on its (merged) config on every start.

#### Module bundles

A **bundle** is a named group of modules published by a foundry-module-bundler-server. Instead of listing every module's manifest under `modules`, reference the bundle and each of its members is installed exactly like an individually-listed module:

```json
{
  "bundles": [
    { "id": "abc123" },
    { "id": "abc123", "server": "https://foundry-module-bundler.fly.dev" },
    { "manifest": "https://host/bundle/abc123/manifest" },
    { "id": "private-bundle", "tokenFile": "/run/secrets/bundle_token" }
  ]
}
```

Each entry names the bundle one of two ways:

- **`id`** — resolved against `server` (default `https://foundry-module-bundler.fly.dev`) to `<server>/bundle/<id>/manifest`.
- **`manifest`** — a direct bundle-manifest URL (used as-is; `id`/`server` are ignored).

Optional auth for private/paid bundles:

- **`token`** — sent as `Authorization: Bearer <token>` when fetching the bundle manifest.
- **`tokenFile`** — reads the token from a file instead (docker-secret friendly; trailing whitespace stripped), mirroring `webhookUrlFile`. The token is only ever sent to the bundle server's **own origin** — never leaked to a member's github/foundryvtt.com manifest or download URL. The public bundler server doesn't currently require a token; these are for private bundles and future-proofing.

Bundles are installed **after** `modules`/dev modules and before world creation, reusing the same install logic, so:

- **Dedupe (first install wins).** A module already present — listed explicitly in `modules`, injected as a dev module, or a member of an earlier bundle — is skipped, so explicitly-listed modules win over bundle members and a module shared by two bundles installs once. Versions follow the same rule as `modules`: an already-present module is never re-downloaded to change its version.
- **Per-member outcome.** Each member is installed and recorded individually (see [Setup Result File](#setup-result-file) — `steps.bundles`). A member that fails (e.g. a premium module whose download needs the operator's own Foundry auth) is recorded as failed and skipped — it does not abort the run, but it does set `success: false`. Only a bundle's members are installed; its wrapper module itself is not.

### Environment Variables

| Variable | Description | Default |
|---|---|---|
| `FOUNDRY_USERNAME` | Foundry account email (enables EULA auto-signing — see [First-run license and EULA](#first-run-license-and-eula)) | — |
| `FOUNDRY_PASSWORD` | Foundry account password | — |
| `FOUNDRY_LICENSE_KEY` | 24-char license key; set directly to auto-sign the EULA without login credentials | — |
| `FOUNDRY_RELEASE_URL` | felddy's presigned/timed download URL (alternative to login for the Foundry download) | — |
| `CONTAINER_CACHE` | Persisted path for the cached Foundry release zip — enables offline boot (see below) | felddy default (disabled unless set) |
| `FOUNDRY_ADMIN_KEY` | Admin password for this instance | — |
| `FOUNDRY_WORLD` | World ID to auto-launch | `my-world` |
| `FOUNDRY_VERSION` | Full Foundry version (e.g. `13.351`) | `13.351` |
| `FOUNDRY_PORT` | Host port to expose Foundry on | `30000` |
| `QUICKSILVER_CONFIG` | Path to config file inside container | `/foundry-config.json` |
| `FOUNDRY_DATA` | Foundry data directory | `/data` |

All other `FOUNDRY_*` variables are passed through to felddy/foundryvtt.

#### Release cache and offline boot

Set `CONTAINER_CACHE` to a persisted path (a host bind-mount or named volume) to keep the downloaded Foundry release zip across container recreations. felddy resolves the download URL from foundryvtt.com *before* consulting the cache, so a warm cache alone still contacts the release endpoint — which rate-limits (HTTP 429) when several containers start at once. This image closes that gap: on a cache hit the entrypoint hands felddy a `file://` URL for the cached zip, so no release call is made. Pair `CONTAINER_CACHE` with `FOUNDRY_LICENSE_KEY` (or an already-signed `Config/license.json` on the data volume) and the entrypoint drops the account credentials too, so a warmed container boots with **no network calls at all**.

Several Foundry majors can share one cache path: the cache is split into a per-version subdirectory (`<CONTAINER_CACHE>/<FOUNDRY_VERSION>/`) automatically, so v12/v13/v14 containers — each running as a different uid — never collide over cache ownership. The first boot of each version downloads once (with credentials or a presigned URL); every boot after is served from the cache.

#### Docker secrets (`*_FILE` variants)

Each credential variable also accepts a `*_FILE` companion pointing at a file whose contents become the value — the standard Docker secrets convention, so orchestrators never have to put foundryvtt.com credentials in plain container env:

```yaml
services:
  foundry:
    environment:
      - FOUNDRY_USERNAME_FILE=/run/secrets/foundry_username
      - FOUNDRY_PASSWORD_FILE=/run/secrets/foundry_password
    secrets:
      - foundry_username
      - foundry_password

secrets:
  foundry_username:
    file: ./secrets/foundry_username.txt
  foundry_password:
    file: ./secrets/foundry_password.txt
```

Supported: `FOUNDRY_USERNAME_FILE`, `FOUNDRY_PASSWORD_FILE`, `FOUNDRY_ADMIN_KEY_FILE`, `FOUNDRY_LICENSE_KEY_FILE`, `FOUNDRY_PASSWORD_SALT_FILE`, `FOUNDRY_SERVICE_KEY_FILE`. Setting both a variable and its `_FILE` variant is an error. Trailing newlines are stripped. (felddy's own JSON secret at `/run/secrets/config.json` still works too and takes precedence, since felddy applies it after this image resolves the `*_FILE` variants.)

### Dev Module Injection

Mount a built module directory into `/dev-modules/{moduleId}/`:

```yaml
volumes:
  - ./path/to/my-module/dist:/dev-modules/my-module:ro
```

Any directory under `/dev-modules/` is automatically copied into the Foundry modules directory before Foundry starts.

### Importing an existing world

Mount an existing world read-only at `/import` and it's placed into the data dir on first boot — a world export from The Forge (`.zip`), any Foundry world directory or a zip of one, or a data tree containing `worlds/<id>/`:

```yaml
volumes:
  - ./my-forge-export.zip:/import/world.zip:ro
```

Each world lands in `Data/worlds/<id>` (extracted via the zip's central directory, placed atomically, **never overwriting** an existing world) and is imported once per source. Each is reconciled against this image's Foundry build first: a different major, or a newer build than the image, fails the boot with the reason. Compatible worlds are stamped up to the running build (same generation, never a downgrade) so they auto-launch unattended. With no `foundry-config.json`, imported worlds are auto-provisioned — their system installed (dnd5e out of the box; add other systems' manifests to the config) and a passwordless `Gamemaster` added so you can log in (an imported world's original passwords can't be recovered). With a config, list the imported world's id to converge users/settings onto it.

**Copying a full install.** Point `/import` at a whole Foundry data directory — another install, or another container's `/data` — and its systems and modules are copied in too, at their exact installed versions, along with the rest of `Data/` (uploads, asset libraries) that the worlds reference. A system or module needing a newer build than the target (its `compatibility.minimum`) fails the boot the same way, and on a version clash between sources the highest wins. A package dir that is a symlink (a dev checkout) is followed when its target is also mounted into the container.

The Forge exports reference art hosted at `assets.forge-vtt.com` that isn't in the zip. By default that art is downloaded into the world's `assets/forge/` and the references rewritten to the local copies, so the world renders without a Forge account; set `import.rewriteForgeAssets: false` (or `QUICKSILVER_KEEP_REMOTE_ASSETS=1`) to keep the remote URLs.

### Exporting a world

Produce a portable, Forge/Foundry-compatible archive of a world:

```bash
docker compose exec foundry node /quicksilver/setup/dist/backup.js --export-world my-world
# --export writes every world
```

The archive is an `<id>/`-rooted `.zip` (world.json + data + packs + assets) written to `export.outputDir` (default `/data/quicksilver-exports`) — the same shape The Forge's *Import World* and a manual Foundry restore accept, so a world moves between hosts by unzipping into `Data/worlds/`.

### Re-provisioning

Setup has update-not-just-create semantics: changing `foundry-config.json` and restarting the container applies the changes to an already-created world (with an orchestrator: stop Foundry, run setup, restart). Rules:

- **Systems/modules** are installed if missing; already-installed packages are left at their current version.
- **Settings** are upserted by key — new keys are added, changed values updated, and keys not in the config (including anything configured in-app) are untouched. `core.moduleConfiguration` is merged per module (config wins for modules it names), so modules enabled in-app stay enabled.
- **Users** are upserted by name — missing users are created, and an existing user's `role` and `password` are updated when the config changes. Users not in the config are untouched, and users are never deleted. A configured password is only re-applied when it *changes in the config* (tracked via a fingerprint in `/data/.quicksilver-provision-state.json`), so a password changed in-app survives restarts unless the config supplies a new one.

When nothing in the config changed, re-runs write nothing — the world database is untouched byte-for-byte.

### Setup Result File

At the end of every provisioning run the setup script writes a machine-readable summary to `/data/.quicksilver-setup-result.json`, so an orchestrator can verify provisioning without parsing logs:

```json
{
  "version": 2,
  "startedAt": "2026-07-05T12:00:00.000Z",
  "finishedAt": "2026-07-05T12:00:04.000Z",
  "foundryVersion": "13.351",
  "configSource": "file",
  "worldId": "my-world",
  "worldIds": ["my-world"],
  "success": true,
  "error": null,
  "steps": {
    "eula": { "status": "ok" },
    "systems": [ { "status": "ok", "manifest": "…", "id": "dnd5e", "version": "5.0.4" } ],
    "system": { "status": "ok", "manifest": "…", "id": "dnd5e", "version": "5.0.4" },
    "modules": [ { "status": "ok", "manifest": "…", "id": "some-module" } ],
    "devModules": { "status": "skipped", "reason": "/dev-modules not mounted" },
    "bundles": [
      {
        "status": "ok",
        "id": "abc123",
        "server": "https://foundry-module-bundler.fly.dev",
        "manifest": "https://foundry-module-bundler.fly.dev/bundle/abc123/manifest",
        "modules": [
          { "status": "ok", "id": "some-module", "version": "1.2.0", "manifest": "…", "detail": "installed" },
          { "status": "failed", "id": "premium-module", "manifest": "…", "error": "Failed to download …: HTTP 403" }
        ]
      }
    ],
    "worlds": [
      {
        "id": "my-world",
        "world": { "status": "ok", "action": "created" },
        "settings": { "status": "ok", "created": 2, "updated": 0, "unchanged": 0 },
        "users": { "status": "ok", "created": 1, "updated": 0, "unchanged": 0 }
      }
    ],
    "world": { "status": "ok", "action": "created" },
    "settings": { "status": "ok", "created": 2, "updated": 0, "unchanged": 0 },
    "users": { "status": "ok", "created": 1, "updated": 0, "unchanged": 0 }
  }
}
```

Each step reports `ok`, `skipped`, or `failed` (with an `error` message). `success` is `true` only when no step failed. Non-fatal step failures (e.g. an unreachable module manifest) don't abort the container — Foundry still starts — but they do set `success: false`, so always check the file rather than just the container state. The file is overwritten on every start; a fatal setup error still writes the file (with `success: false`) before the container aborts.

Multi-world runs get one `steps.worlds[]` group per configured world (in config order), and `worldIds` lists them all. The flat `system`/`world`/`settings`/`users` keys (and singular `worldId`) are v1 compatibility mirrors of the first system/world and may be ignored by new consumers; `steps.systems[]` has one entry per configured system.

`steps.bundles[]` (additive in v2, one entry per configured [bundle](#module-bundles) in config order) records the resolved `id`/`server`/`manifest`, a `status` (`failed` only when the bundle manifest itself can't be fetched or resolved), and a `modules[]` array of per-member results in the same shape as `steps.modules[]`. A failed bundle member counts toward `success` exactly like a failed top-level module, so an orchestrator sees it in `success`/`error` without the bundle as a whole being marked failed. Consumers that don't understand bundles can ignore the key; it defaults to `[]`.

## World backups and asset bloat tracking

Because qsl-lite owns the data volume, it can do what a Foundry module cannot from inside a live world: back up the real world databases, measure on-disk asset sizes, report host disk usage, and find duplicated uploads. Both jobs are optional and configured in `foundry-config.json`. When either is enabled a lightweight scheduler starts alongside Foundry, wakes on an interval (default 600s, override with `QUICKSILVER_MAINTENANCE_INTERVAL`), and runs whatever is due.

```json
{
  "backups": {
    "enabled": true,
    "hour": 4,
    "intervalDays": 1,
    "retention": 14,
    "worlds": ["*"],
    "outputDir": "/backups",
    "includeFullData": false,
    "mode": "archive",
    "compression": "zstd",
    "webhookUrl": "https://discord.com/api/webhooks/…"
  },
  "bloatTracking": {
    "enabled": true,
    "hour": 5,
    "intervalDays": 1,
    "historyLength": 90,
    "minFreePercent": 10,
    "duplicateScan": true,
    "duplicateMinBytes": 65536,
    "webhookUrl": "https://discord.com/api/webhooks/…"
  }
}
```

**`backups`** — once every `intervalDays` (default 1), at local `hour` (0–23, default 4), each selected world directory under `Data/worlds/` is backed up to `outputDir`.

- `worlds` — world ids, or `["*"]`/omitted for every world present.
- `retention` — snapshots kept **per world** (a slot ring; older ones are deleted). Running daily with `retention: 14` keeps two weeks.
- `outputDir` — default `/data/quicksilver-backups`. It sits **outside** `Data/`, so snapshots are never served over Foundry's unauthenticated static route. **Bind-mount a host path or a separate volume here** for real disaster recovery, e.g. `-v /srv/foundry-backups:/backups` (then set `"outputDir": "/backups"`); the default lives on the same volume as the data it backs up. Because the archives land on a host mount, they survive the container's ephemeral layer and you can zip or `rsync` them onward to offsite storage.
- `mode` — `archive` (default) writes one compressed tarball per world per run; `mirror` keeps an **incremental snapshot tree** instead: each run `rsync`s the world into a fresh timestamped directory, hardlinking files unchanged since the previous snapshot (`--link-dest`). Every snapshot is a full, directly-browsable copy, but only changed files cost new disk or copy time — fast, and light on the DB. `retention` bounds the number of snapshot dirs. (Mirror needs `rsync`; if it's missing the run falls back to a full copy.)
- `includeFullData` — also back up the entire `Data/` directory (systems, modules, all assets) each run. Heavy; off by default.
- `compression` (archive mode) — `gzip` (default, universally available), `zstd` (multithreaded, `zstd -T0`, so it uses every host core the container can see; used only when the `zstd` binary is present, else falls back to gzip), or `none` (uncompressed tar). For an uncompressed *incremental* dump use `mode: "mirror"` rather than `compression: "none"`.
- `webhookUrl` / `webhookUrlFile` — optional Discord webhook posted on each run (success/failure + per-world sizes). `webhookUrlFile` reads the URL from a file (docker-secret friendly). The URL is never written to logs or to the status file.

> **Live-world consistency caveat.** Backups run against a *running* world, so the LevelDB files can shift mid-copy. `tar` (exit 1) and `rsync` (exit 24) both report this and the run records a per-snapshot warning but still succeeds — the snapshot is restorable, just not guaranteed byte-consistent for a document written during the exact copy window. Mirror mode keeps that window short (only changed files are transferred). For a byte-perfect backup, an orchestrator should stop the container, run one cycle, and restart (the gm-daemon backup trigger on the quicksilver roadmap).

**`bloatTracking`** — once every `intervalDays` at local `hour` (default 5), `du` measures each top-level `Data/` directory and each world, recording totals and deltas against the previous scan into the status file's bounded `history` (`historyLength` samples, default 90). The same job also reports host disk usage and scans for duplicated uploads. Optional Discord report with the same webhook options; when space is low the report is flagged as a warning.

- `minFreePercent` / `minFreeBytes` — warn (log + Discord) when the data volume's free space drops below this share or byte count. Free space is measured with `statfs` on `FOUNDRY_DATA`.
- `duplicateScan` (default on) — scan for **byte-identical** files across the worlds and other user-data dirs (`systems`/`modules` and LevelDB stores are skipped) and report how many duplicate groups exist and how many bytes are wasted. This catches the classic Foundry bloat where players re-upload the same token or map. Files are grouped by size first and only same-size files are hashed (sha256), so the scan is cheap.
- `duplicateMinBytes` — ignore files smaller than this in the duplicate scan (default 65536, i.e. 64 KiB), so tiny incidental files don't dominate the report.
- `scanDirs` — optional explicit list of directories to scan for duplicates, overriding the default (all non-package `Data/` subdirectories).

### Backup status file (the module-facing contract)

Both jobs write a versioned JSON summary to `Data/quicksilver/status.json` — under `Data/`, so it is fetchable over Foundry's static route (unlike the archives and the setup-result file, which are not). This is the contract the [foundry-server-to-server](https://github.com/ThreeHats/foundry-server-to-server) module reads to surface backup/bloat state in-world; it contains only sizes, timestamps, filenames, and schedule — **no secrets** (the webhook URL is reduced to a `webhookConfigured` boolean).

```json
{
  "version": 1,
  "generator": "quicksilvervtt-lite",
  "generatedAt": "2026-07-06T04:00:12.000Z",
  "backups": {
    "enabled": true,
    "schedule": { "hour": 4, "intervalDays": 1 },
    "mode": "archive",
    "retention": 7,
    "outputDir": "/data/quicksilver-backups",
    "worlds": ["my-world"],
    "webhookConfigured": true,
    "lastRun": {
      "startedAt": "2026-07-06T04:00:08.000Z",
      "finishedAt": "2026-07-06T04:00:12.000Z",
      "status": "ok",
      "error": null,
      "archives": [
        { "world": "my-world", "file": "my-world.2026-07-06_04-00-08-000Z.tar.gz",
          "sizeBytes": 1048576, "status": "ok", "warning": null }
      ]
    },
    "archives": [
      { "world": "my-world", "file": "my-world.2026-07-06_04-00-08-000Z.tar.gz",
        "sizeBytes": 1048576, "createdAt": "2026-07-06T04:00:12.000Z" }
    ],
    "history": [
      { "startedAt": "2026-07-06T04:00:08.000Z", "status": "ok", "totalBytes": 1048576, "archiveCount": 1 }
    ]
  },
  "bloat": {
    "enabled": true,
    "schedule": { "hour": 5, "intervalDays": 1 },
    "dataDir": "/data/Data",
    "lastScanAt": "2026-07-06T05:00:03.000Z",
    "totalBytes": 524288000,
    "directories": [ { "path": "worlds", "bytes": 400000000, "deltaBytes": 1048576 } ],
    "worlds": [ { "id": "my-world", "bytes": 400000000, "deltaBytes": 1048576 } ],
    "disk": { "path": "/data", "totalBytes": 50000000000, "freeBytes": 20000000000, "usedBytes": 30000000000, "usedPercent": 60 },
    "lowSpace": false,
    "duplicates": {
      "scanned": true,
      "groups": 3,
      "wastedBytes": 12582912,
      "top": [ { "hash": "…", "sizeBytes": 4194304, "count": 2, "paths": ["worlds/my-world/scenes/map.webp", "worlds/my-world/tokens/map.webp"] } ]
    },
    "webhookConfigured": false,
    "history": [
      { "scanAt": "2026-07-06T05:00:03.000Z", "totalBytes": 524288000, "directories": { "worlds": 400000000 } }
    ]
  }
}
```

Contract rules: `version` is bumped on breaking changes; new keys (`backups.mode`, `bloat.disk`/`lowSpace`/`duplicates`) are additive and safe for older consumers to ignore. `backups`/`bloat` are `null` when that job is disabled. `lastRun`/`lastScanAt` are `null` until the first run, so the module can distinguish "configured, not yet run" from "never configured". `lastRun.status` is `ok`, `partial` (some worlds failed), or `failed` (all failed). `deltaBytes` compares against the previous scan (0 on the first). `disk` is `null` where `statfs` is unavailable; `lowSpace` reflects the `minFreePercent`/`minFreeBytes` thresholds; `duplicates` is `null` when `duplicateScan` is off. Sizes are bytes; `du`-block usage for directories, file size for archives (or `du` of the tree for mirror snapshots).

The orphaned-asset report (assets no world document references) stays in the module, not here — it needs Foundry document references that only the in-world client can see.

### Resetting Setup

```bash
docker compose down -v   # wipes all volumes and re-runs setup on next start
```

## Composing with Other Services

See `docker-compose.relay.yml` for an example alongside the [Foundry REST API relay](https://github.com/ThreeHats/foundryvtt-rest-api-relay).

## Building Locally

```bash
# Latest build of a Foundry major:
FOUNDRY_VERSION=13 docker compose build
# Or pin an exact build:
docker build --build-arg FOUNDRY_VERSION=13.351 -t quicksilvervtt-lite:13.351 .
```

`FOUNDRY_VERSION` (build arg) is the felddy base tag — a major like `13` (tracks that major's latest build) or a full version like `13.351` (pins an exact build). Either keeps Node matched to Foundry.

## Published Tags

Published to Docker Hub as `threehats/quicksilvervtt-lite`. CI builds one image per Foundry **major** (`11`–`14`); each is tagged both ways so you can float or pin:

| Tag | Meaning |
|---|---|
| `latest` | The highest published Foundry major (currently `14`, floating) |
| `13` | Latest Foundry 13.x build (floating) |
| `13.351` | The exact build that `13` currently resolves to |
| `13-1.0.0` / `13.351-1.0.0` | Pinned to a specific quicksilvervtt-lite release |

Images are multi-arch (`linux/amd64` and `linux/arm64`), so they run natively on Apple Silicon and ARM servers.

The base is pinned per major because felddy bundles a specific Node.js version with each Foundry release (Foundry 13 → Node 22, Foundry 14 → Node 24) — pinning keeps Node matched and avoids felddy's version-mismatch warning. The full version in the tag is resolved automatically at build time from the felddy major tag, so there are no version numbers to maintain. Rebuilds happen on release tags and via manual workflow dispatch.
