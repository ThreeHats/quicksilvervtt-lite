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
FOUNDRY_PORT=30000

# Build argument, not a runtime setting. See "Building Locally" in README.md.
FOUNDRY_VERSION=13.351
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

The image checks the config against [`setup/foundry-config.schema.json`](setup/foundry-config.schema.json) at each boot. When the file is not valid JSON, or does not match the schema, the boot stops, and the setup result file gives the reason. The image does not use a default world in its place. A key that the schema does not name is legal. Thus an older image accepts a config for a newer image. See [Config file contract](#config-file-contract).

**`version`** (optional, on each `system`, `systems` or `modules` entry) pins the package version. A manifest URL such as `releases/latest/download/module.json` gives the version that it holds today. Thus a pin makes the run repeatable. The install fails when the manifest, or a copy that is already on disk, holds a different version.

```json
{ "manifest": "https://example.com/some-module/module.json", "version": "1.2.0" }
```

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
- World ids must be unique, and each entry needs an `id`. Setup needs `title` and `system` only to **create** a world. Thus an entry that only adds `users` or `settings` to an [imported](#importing-an-existing-world) world needs only its `id`. When an entry breaks these rules, setup stops before it writes anything.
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

#### Config file contract

This section is for a tool that writes `foundry-config.json` for lite.

**The schema file.** The schema is in three locations, and the three copies are the same:

- In this repository: [`setup/foundry-config.schema.json`](setup/foundry-config.schema.json).
- In each image: `/quicksilver/foundry-config.schema.json`.
- As an asset of each lite GitHub release.

`setup/schema.ts` is the source. `pnpm run schema` writes the JSON file from it.

**`x-schema-version`.** The top level of the schema file has an integer `x-schema-version`. Today it is `1`. It increases only when a change can refuse a config that the previous version accepted. A new optional key does not change it. Thus a generator that writes for version `n` works with each image that has version `n`.

**Validation.** Each boot checks the config against the schema of that image. A config that does not match stops the boot, and the setup result file gives the reason. There is no fallback to a default world. A key that the schema does not name is legal. Thus an older image accepts a config for a newer image.

**`null` values.** A generator omits an optional value. quicksilvervtt-lite also reads `null` as an omitted value, but a standard validator of the schema file refuses `null`. Inside the free-form objects `settings` and `world.settings`, a `null` value stays, because a Foundry setting can be `null`. A `null` item in an array is an error.

**The slug rule.** `world.id` and `world.system` must match `^(?!\.{1,2}$)[A-Za-z0-9_.-]+$`: letters, digits, `_`, `.` and `-`. The values `.` and `..` are refused, because the world id becomes a directory name under `Data/worlds/`. To make an id from a name, change it to lower case, change each space to `-`, and remove each other character that the rule refuses. For example, `"My World"` becomes `"my-world"`.

**`qsl config init`** writes a new config that matches the schema. Run it in the container. This example writes the config to stdout, and the shell writes it to a file on the host:

```bash
docker compose exec -T foundry qsl config init --world "My World" > foundry-config.json
```

`--world` takes an id or a name. The command makes the id from a name with the slug rule, and writes the id to stderr. The world title is the `--world` value, unless you give `--title`. The system is `dnd5e` with the manifest for the Foundry major of the image, unless you give `--system` and `--system-manifest`. `--module <manifest-url>` adds a module, and you can give it more than one time. `--gm-password-file <path>` adds a `Gamemaster` user (role 4) with the password from that file. Use `-` to read the password from stdin. The file that `--out` writes has mode `0600`. The command does not replace a file that exists, unless you give `--force`. Without `--out`, the config goes to stdout.

**`qsl config export`** writes the config of the last boot. This includes the config that lite made when there was no config file. A user that lite provisioned itself is not in the export. The export replaces each secret with `<redacted>`: the user passwords, `bundles[].token`, `backups.webhookUrl` and `bloatTracking.webhookUrl`. It does not redact other values. The values in `settings`, `world.settings` and `worlds[].settings` (for example, the API key of a module) and the manifest URLs (for example, a `?key=` parameter or a user name and password in the URL) stay as they are. Examine them before you share the export. A boot stops when a config holds `<redacted>`, thus put the real values back before you use the export. `--with-secrets` writes the secrets as they are. `--out <file>` writes a `0600` file and replaces a file that exists.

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
| `FOUNDRY_PORT` | Host port to expose Foundry on | `30000` |
| `QUICKSILVER_CONFIG` | Path to config file inside container | `/foundry-config.json` |
| `FOUNDRY_DATA` | Foundry data directory | `/data` |

All other `FOUNDRY_*` variables are passed through to felddy/foundryvtt.

`FOUNDRY_VERSION` is a build argument, not a runtime variable. See [Building Locally](#building-locally).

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

Each world goes to `Data/worlds/<id>`. Setup extracts it through the central directory of the zip and moves it into place in one step. It **never replaces** a world that exists. Each source is imported one time. When a part of a source does not import, the `import` step fails and the next boot imports that source again. First, setup compares each world with the Foundry build of this image. When the world is from a different major, or from a newer build than the image, the boot stops and gives the reason. Setup stamps each compatible world with the running build (in the same major, never to an older build). Thus the world starts without a click. When a stamp would make Foundry skip one of its core migrations, the world keeps its version and the `stamp` step fails.

Without a `foundry-config.json`, setup provisions each world in the data directory. It installs their system. The default is dnd5e. To install a different system, add its manifest to the config. Only worlds that quicksilvervtt-lite imported also get a `Gamemaster` with an empty password, because nobody can recover the passwords of an imported world. Other worlds in the data directory keep their users. Setup creates this `Gamemaster` one time, at the first boot after the import, and records it in `.quicksilver-provision-state.json`. After that, a password that you set in Foundry stays, and a renamed or deleted `Gamemaster` does not come back. If you remove the provision state file, each imported `Gamemaster` gets an empty password again. With a config, add the id of the imported world to converge users and settings on it.

**Copying a full install.** You can point `/import` at a full Foundry data directory, for example a different install or the `/data` of a different container. Then setup also copies its systems and modules at their installed versions, and the other content of `Data/` (uploads and asset libraries) that the worlds use. When a system or module needs a newer build than the image (its `compatibility.minimum`), the boot stops in the same way. When two sources have different versions of a package, setup uses the highest version. When a package directory is a symlink (for example a dev checkout), setup follows it if its target is also mounted in the container. Inside a world, a package or `Data/`, setup copies a symlink as a file only when its target is a file inside the import source. It skips each other symlink and writes a warning.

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

`FOUNDRY_VERSION` is a build argument. It is the felddy base tag: a major, for example `13` (the newest build of that major), or a full build, for example `13.351` (one exact build). Both forms keep the Node version correct for that Foundry build.

The image holds the value of `FOUNDRY_VERSION`. A value that the container gets at run time goes to felddy, not to quicksilver. When that value is not the build in the image, felddy downloads that other Foundry build. Then the Node version of the image does not match the Foundry build. The compose file uses `FOUNDRY_VERSION` from `.env` for the base tag, for the image tag and in the container. Thus keep it equal to the build that you built.

## Published Tags

Docker Hub has the images as `threehats/quicksilvervtt-lite`. CI builds one image for each **supported Foundry build**. [`versions.json`](versions.json) gives the list: the newest 3 builds of each supported major. The publish, watch, promote and test workflows read this file. Each image is multi-arch (`linux/amd64` and `linux/arm64`), thus it runs on Apple Silicon and on ARM servers.

| Tag | Image | When the tag moves |
|---|---|---|
| `:<build>-pre`, for example `14.368-pre` | The newest candidate image of that build | Each time CI publishes a candidate of that build. |
| `:<major>-pre`, for example `14-pre` | The newest candidate image of that major | Each time CI publishes a candidate of that major. |
| `:<build>`, for example `14.368` | The approved image of that build | A new build gets this tag when CI publishes its first candidate. After that, the tag moves only after a maintainer approves the promote. |
| `:<major>`, for example `14` | The approved image of the newest supported build of that major | Only after a maintainer approves the promote. |
| `:latest` | The approved image of the newest supported build of the highest supported major | Only after a maintainer approves the promote. |
| `:<build>-<rel>` and `:<major>-<rel>`, for example `13.351-0.6.0` and `13-0.6.0` | The image of one quicksilvervtt-lite release | Never. A release tag adds them. Only the newest build of a major gets `:<major>-<rel>`. |

How an image gets to `:<build>`, `:<major>` and `:latest`:

1. Each day, the watch workflow looks for new Foundry builds. It also looks for a new felddy base for the newest build of each supported major. Each build that it finds is a candidate. A new build also gets a pull request that adds it to `versions.json`.
2. CI publishes the candidate as `:<build>-pre` and `:<major>-pre`, and makes a GitHub pre-release.
3. A relay integration run tests the candidate image.
4. When the relay run passes, the promote workflow waits for the approval of a maintainer.
5. After the approval, the promote points `:<build>` at the tested image. When `versions.json` gives the floating tags to that build, it also moves `:<major>` and `:latest`. The promote copies the tested image digest. It does not build the image again. The watch opens one `versions.json` pull request for each major. Only the promote of the newest build in that pull request merges it, thus no untested build gets into `versions.json`.

A quicksilvervtt-lite release tag, for example `0.6.0`, goes through the same steps. For the newest build of each supported major, CI publishes `:<build>-pre`, `:<major>-pre`, `:<build>-<rel>` and `:<major>-<rel>`. For each other supported build, it publishes only `:<build>-<rel>`. The release tag moves no tag that users run. The approved promote of the newest build of a major also moves `:<build>` of each older build of that major to its `:<build>-<rel>` image, when that image exists. The relay run tested the release code only on the newest build of that major.

The table shows the tags that `versions.json` gives to each build:

<!-- versions:begin -->
| Tags | Foundry build | Node |
|---|---|---|
| `latest`, `14`, `14.371` | 14.371 | 24 |
| `14.370` | 14.370 | 24 |
| `14.369` | 14.369 | 24 |
| `13`, `13.351` | 13.351 | 22 |
| `13.350` | 13.350 | 22 |
| `13.348` | 13.348 | 22 |
| `12`, `12.343` | 12.343 | 18 |
| `12.331` | 12.331 | 18 |
| `12.330` | 12.330 | 18 |
<!-- versions:end -->

A script writes that table. Run `node setup/dist/versions.js readme` after you change `versions.json`.

The base image is pinned for each build, because felddy bundles one Node.js version with each Foundry release. The pin keeps the Node version correct and prevents the felddy version warning. When a build leaves the support window, its entry stays in `versions.json` with `"supported": false`. CI publishes no image for it, but `docker build --build-arg FOUNDRY_VERSION=<build>` still builds it.
