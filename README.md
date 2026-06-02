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
2. Downloads and installs the configured system
3. Downloads and installs any configured modules
4. Copies any dev modules from `/dev-modules/`
5. Creates the configured world
6. Writes the configured settings to the world database

On subsequent starts setup is skipped (idempotent via a marker file in the volume).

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
  "settings": {
    "core.moduleConfiguration": { "some-module": true },
    "some-module.someKey": "some-value"
  }
}
```

Uncomment the volume mount in `docker-compose.yml` to use it.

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

### Dev Module Injection

Mount a built module directory into `/dev-modules/{moduleId}/`:

```yaml
volumes:
  - ./path/to/my-module/dist:/dev-modules/my-module:ro
```

Any directory under `/dev-modules/` is automatically copied into the Foundry modules directory before Foundry starts.

### Resetting Setup

```bash
docker compose down -v   # wipes all volumes and re-runs setup on next start
```

## Composing with Other Services

See `docker-compose.relay.yml` for an example alongside the [Foundry REST API relay](https://github.com/ThreeHats/foundryvtt-rest-api-relay).

## Building Locally

```bash
FOUNDRY_VERSION=13.351 docker compose build
# or directly:
docker build --build-arg FOUNDRY_VERSION=13.351 -t quicksilvervtt-lite:13.351 .
```

## Published Tags

Images are published per Foundry version to Docker Hub as `threehats/quicksilvervtt-lite`, tagged by Foundry version (e.g. `13.351`) and pinned with the release version (e.g. `13.351-0.1.0`).

The base image is pinned per Foundry version because felddy bundles a specific Node.js version with each Foundry release (Foundry 13 → Node 22, Foundry 14 → Node 24). Pinning keeps Node matched to Foundry and avoids felddy's version-mismatch warning.

`FOUNDRY_VERSION` selects the image to build/run and must be a full version (e.g. `13.351`), matching an available [felddy/foundryvtt tag](https://hub.docker.com/r/felddy/foundryvtt/tags).
