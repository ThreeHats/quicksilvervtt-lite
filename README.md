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
1. Signs the software license (no EULA click required)
2. Downloads and installs the configured system(s)
3. Downloads and installs any configured modules
4. Copies any dev modules from `/dev-modules/`
5. Creates the configured world (or worlds — see [Multiple worlds](#multiple-worlds))
6. Writes the configured users and settings to each world database

Setup re-runs on every start and converges the world(s) on the config (see [Re-provisioning](#re-provisioning) below); when nothing changed it is a no-op.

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
- Each world's `world.json` records the version of *its* system (matched by system id from the installed manifest).
- World ids must be unique, and every entry needs `id`/`title`/`system` — violations fail setup before anything is written.
- Foundry still auto-launches only one world: whichever id `FOUNDRY_WORLD` names. The others are provisioned and selectable from the Setup screen (or launched by an orchestrator).
- [Re-provisioning](#re-provisioning) applies per world — every world in the array is converged on its (merged) config on every start.

### Environment Variables

| Variable | Description | Default |
|---|---|---|
| `FOUNDRY_USERNAME` | Foundry account email | — |
| `FOUNDRY_PASSWORD` | Foundry account password | — |
| `FOUNDRY_ADMIN_KEY` | Admin password for this instance | — |
| `FOUNDRY_WORLD` | World ID to auto-launch | `my-world` |
| `FOUNDRY_VERSION` | Full Foundry version (e.g. `13.351`) | `13.351` |
| `FOUNDRY_PORT` | Host port to expose Foundry on | `30000` |
| `QUICKSILVER_CONFIG` | Path to config file inside container | `/foundry-config.json` |
| `FOUNDRY_DATA` | Foundry data directory | `/data` |

All other `FOUNDRY_*` variables are passed through to felddy/foundryvtt.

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
