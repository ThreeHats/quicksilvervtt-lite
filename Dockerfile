# syntax=docker/dockerfile:1
#
# quicksilvervtt-lite — Foundry VTT with automated world/module/settings configuration.
# Extends felddy/foundryvtt, which handles license validation and Foundry download.
#
# The base image is pinned to a specific Foundry version (FOUNDRY_VERSION build arg)
# so felddy's bundled Node version matches what that Foundry version expects. This
# is why images are published per Foundry version rather than as a single tag.
#
# Runtime env vars (passed through to felddy):
#   FOUNDRY_USERNAME / FOUNDRY_PASSWORD  — Foundry account credentials for download
#   FOUNDRY_ADMIN_KEY                    — admin password for the Foundry instance
#   FOUNDRY_WORLD                        — world ID to auto-launch on startup
#   FOUNDRY_TELEMETRY                    — set to "true" to enable telemetry (default: false)
#
# Docker-secrets convention: every credential var above (plus FOUNDRY_LICENSE_KEY,
# FOUNDRY_PASSWORD_SALT, FOUNDRY_SERVICE_KEY) also accepts a *_FILE variant
# (e.g. FOUNDRY_PASSWORD_FILE=/run/secrets/foundry_password) whose file contents
# are used as the value. Handled by quicksilver-entrypoint.sh before felddy runs.
#
# Quicksilver-specific env vars:
#   QUICKSILVER_CONFIG  — path to foundry-config.json inside the container (default: /foundry-config.json)
#   FOUNDRY_DATA        — Foundry data directory (default: /data, matches felddy)
#
# Volumes:
#   /data                    — Foundry data directory (persistent)
#   /foundry-config.json     — configuration file (mount read-only)
#   /dev-modules/{moduleId}/ — local module builds to install (mount read-only)

# felddy base tag — a major (e.g. "13", tracks that major's latest build) or a
# full version (e.g. "13.351", pins an exact build). Either keeps Node matched.
ARG FOUNDRY_VERSION=13.351

# ── Build stage ───────────────────────────────────────────────────────────────
# classic-level ships N-API prebuilds, so the builder's Node version need not match
# the runtime's. Prune devDeps after compiling so the runtime stage copies only the
# runtime deps (classic-level, unzipper), not TypeScript and the @types packages.
FROM node:22-bookworm AS builder

WORKDIR /quicksilver/setup
RUN corepack enable
COPY setup/package.json setup/pnpm-lock.yaml setup/.npmrc ./
RUN pnpm install --frozen-lockfile
COPY setup/*.ts setup/tsconfig.json ./
RUN pnpm exec tsc && pnpm prune --prod

# ── Runtime stage ─────────────────────────────────────────────────────────────
# No USER/WORKDIR overrides: felddy bases differ (v12: /home/foundry + root,
# v13+: /home/node + node) and their relative ./entrypoint.sh depends on the
# inherited values, so both are left untouched.
FROM felddy/foundryvtt:${FOUNDRY_VERSION}

# Compiled setup script + its node_modules (classic-level N-API prebuild, unzipper)
COPY --from=builder /quicksilver/setup/node_modules /quicksilver/setup/node_modules
COPY --from=builder /quicksilver/setup/dist /quicksilver/setup/dist

# Config schema at a fixed path, for tools that write foundry-config.json
COPY setup/foundry-config.schema.json /quicksilver/foundry-config.schema.json

# qsl config export / qsl config init
COPY --chmod=755 qsl /usr/local/bin/qsl

# Patch scripts, sourced (not executed) by felddy's entrypoint after Foundry is installed
COPY --chmod=755 patches/ /quicksilver/patches/

# Entrypoint wrapper: resolves FOUNDRY_*_FILE Docker secrets into their plain
# env vars, then execs felddy's own relative ./entrypoint.sh (cwd-correct on
# every felddy generation). Declaring ENTRYPOINT resets the inherited CMD, so
# felddy's CMD is restated verbatim below — verified identical across the
# felddy 11/12/13/14 bases.
COPY --chmod=755 quicksilver-entrypoint.sh /quicksilver/entrypoint.sh
ENTRYPOINT ["/quicksilver/entrypoint.sh"]
CMD ["resources/app/main.mjs", "--port=30000", "--headless", "--noupdate", "--dataPath=/data"]

ENV CONTAINER_PATCHES=/quicksilver/patches
ENV QUICKSILVER_CONFIG=/foundry-config.json
ENV FOUNDRY_DATA=/data
# Disable telemetry by default — prevents the data-sharing dialog on first run.
# Foundry treats any non-null value as "decided" and only true (strict) as on,
# so this works across felddy versions regardless of how they coerce the value.
ENV FOUNDRY_TELEMETRY=false
