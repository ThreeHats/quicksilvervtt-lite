# quicksilvervtt-lite

A Docker image for running [FoundryVTT](https://foundryvtt.com/) with automated world creation, system/module installation, and settings configuration.

Built on top of [felddy/foundryvtt](https://github.com/felddy/foundryvtt-docker), which handles Foundry download and license validation.

## Quick Start

```bash
cp foundry-config.example.json foundry-config.json
# Edit foundry-config.json with your world/system/module preferences

FOUNDRY_USERNAME=you@example.com \
FOUNDRY_PASSWORD=yourpassword \
FOUNDRY_ADMIN_KEY=adminpassword \
docker compose up -d
```

Foundry will be available at `http://localhost:30000`.

On first startup, the setup script runs automatically and:
1. Downloads and installs the configured system
2. Downloads and installs any configured modules
3. Copies any dev modules from `/dev-modules/`
4. Creates the configured world
5. Writes the configured settings to the world database

On subsequent starts (if the data volume persists), setup is skipped.

## Configuration

### `foundry-config.json`

Mount at `/foundry-config.json` (or override with `QUICKSILVER_CONFIG` env var).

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

### Environment Variables

| Variable | Description | Default |
|---|---|---|
| `FOUNDRY_USERNAME` | Foundry account email (for download) | — |
| `FOUNDRY_PASSWORD` | Foundry account password | — |
| `FOUNDRY_ADMIN_KEY` | Admin password for this instance | — |
| `FOUNDRY_WORLD` | World ID to auto-launch | — |
| `FOUNDRY_VERSION` | Foundry major version (for world.json stubs) | `13` |
| `QUICKSILVER_CONFIG` | Path to config file inside container | `/foundry-config.json` |
| `FOUNDRY_DATA` | Foundry data directory | `/data` |

All other `FOUNDRY_*` variables are passed through to felddy/foundryvtt.

### Dev Module Injection

Mount a built module directory into `/dev-modules/{moduleId}/`:

```yaml
volumes:
  - ./path/to/my-module/dist:/dev-modules/my-module:ro
```

Any directory found in `/dev-modules/` is automatically copied into the Foundry modules directory before Foundry starts.

### Resetting Setup

To force re-running setup (e.g., after changing `foundry-config.json`):

```bash
docker compose down -v   # wipes all volumes — full reset including Foundry download
# or for a softer reset, just remove the marker file from the volume
```

## Composing with Other Services

See `docker-compose.relay.yml` for an example that adds the [Foundry REST API relay](https://github.com/ThreeHats/foundryvtt-rest-api-relay).

## Building Locally

```bash
docker build --build-arg FOUNDRY_VERSION=13 -t quicksilvervtt-lite:13 .
```

## Available Tags

| Tag | Foundry Version |
|---|---|
| `latest`, `13` | Foundry v13 |
| `12` | Foundry v12 |
| `11` | Foundry v11 |
| `14` | Foundry v14 |
