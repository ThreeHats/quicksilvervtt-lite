# TODO

## Publishing

- [x] **`latest` tag** — point `threehats/quicksilvervtt-lite:latest` at the highest Foundry major (currently `14`). With per-major images `latest` is ambiguous, so the publish workflow doesn't create one yet. Add a step in `.github/workflows/publish.yml` that also tags/pushes `latest` for the highest major in the matrix.

- [x] **Multi-arch images** — build `linux/arm64` in addition to `linux/amd64` (for Apple Silicon / ARM servers). felddy and classic-level's N-API prebuilds both support arm64, so add `platforms: linux/amd64,linux/arm64` to the `docker/build-push-action` step. Note: slower CI (QEMU emulation or native arm runners).

## Quicksilver integration

Gap work required for qsl-lite to serve as the `docker` Foundry runtime in full Quicksilver (see `quicksilvervtt/ARCHITECTURE.md` → Foundry Runtime Strategy):

- [x] **Re-provisioning existing worlds** — settings/users are written only when a world is first created. "Install a bundle into an existing world" needs the setup to update settings/modules on an already-created world (orchestrator stops Foundry → setup runs → restart; setup already re-runs idempotently on every container start, so the gap is update-not-just-create semantics).

- [x] **Multi-world support** — `foundry-config.json` describes a single world; support a `worlds` array so one data dir can hold several provisioned worlds.

- [x] **Machine-readable provisioning results** — write a result file (e.g. `/data/.quicksilver-setup-result.json` with per-step status/errors) so an orchestrator like gm-daemon can verify provisioning succeeded without parsing logs.

- [x] **Secrets hygiene** — support `FOUNDRY_USERNAME_FILE`/`FOUNDRY_PASSWORD_FILE` (Docker secrets convention) so an orchestrator doesn't have to put foundryvtt.com credentials in plain container env.

- [x] **Host-side world backups + asset bloat tracking** — scheduled `tar` archives of world directories (slot-ring retention, optional full-`Data/` archive, gzip/zstd) and `du`-based asset bloat history, configured in `foundry-config.json` (`backups`/`bloatTracking`), with an optional Discord webhook and a `Data/quicksilver/status.json` contract the foundry-server-to-server module reads. Real byte-level backups the in-world module never could take (native `createBackup` needs `!game.world`; DB files are fetch-blocked). Follow-up: a gm-daemon backup trigger that stops Foundry → runs one cycle → restarts, for byte-consistent archives.
