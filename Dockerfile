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
ARG FOUNDRY_VERSION=13

# ── Build stage ───────────────────────────────────────────────────────────────
# Install the setup script's dependencies and compile its TypeScript. classic-level
# ships N-API prebuilds, so its binary is ABI-stable across Node versions — the
# builder's Node version does not need to match the runtime's, and no native
# toolchain is required.
FROM node:22-bookworm AS builder

WORKDIR /quicksilver/setup
COPY setup/package.json setup/package-lock.json* ./
RUN npm ci
COPY setup/setup.ts setup/tsconfig.json ./
RUN npx tsc

# ── Runtime stage ─────────────────────────────────────────────────────────────
# felddy pinned to the target Foundry version: its baked version matches the
# version it downloads, so there is no version-mismatch warning, and its Node
# version is the one that Foundry version expects.
FROM felddy/foundryvtt:${FOUNDRY_VERSION}

USER root

# Compiled setup script + its node_modules (classic-level N-API prebuild, unzipper)
COPY --from=builder /quicksilver/setup/node_modules /quicksilver/setup/node_modules
COPY --from=builder /quicksilver/setup/dist /quicksilver/setup/dist

# Patch script sourced by felddy's entrypoint after Foundry is installed
COPY patches/ /quicksilver/patches/
RUN chmod +x /quicksilver/patches/*.sh

# Tell felddy's entrypoint to source our patches after Foundry is installed
ENV CONTAINER_PATCHES=/quicksilver/patches
ENV QUICKSILVER_CONFIG=/foundry-config.json
ENV FOUNDRY_DATA=/data
# Disable telemetry by default — prevents the data-sharing dialog on first run.
# Foundry treats any non-null value as "decided" and only true (strict) as on,
# so this works across felddy versions regardless of how they coerce the value.
ENV FOUNDRY_TELEMETRY=false

# Restore the base image's working directory so its ./entrypoint.sh resolves correctly
WORKDIR /home/node
USER node
