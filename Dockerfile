# syntax=docker/dockerfile:1
#
# quicksilvervtt-lite — Foundry VTT with automated world/module/settings configuration.
# Extends felddy/foundryvtt, which handles license validation and Foundry download.
#
# This image is Foundry-version-agnostic: felddy downloads Foundry at runtime based
# on the FOUNDRY_VERSION env var, and the setup script detects the installed version
# from its package.json. A single image runs any supported Foundry version.
#
# Runtime env vars (passed through to felddy):
#   FOUNDRY_USERNAME / FOUNDRY_PASSWORD  — Foundry account credentials for download
#   FOUNDRY_ADMIN_KEY                    — admin password for the Foundry instance
#   FOUNDRY_WORLD                        — world ID to auto-launch on startup
#   FOUNDRY_VERSION                      — full Foundry version to download (e.g. 13.351)
#
# Quicksilver-specific env vars:
#   QUICKSILVER_CONFIG  — path to foundry-config.json inside the container (default: /foundry-config.json)
#   FOUNDRY_DATA        — Foundry data directory (default: /data, matches felddy)
#
# Volumes:
#   /data                    — Foundry data directory (persistent)
#   /foundry-config.json     — configuration file (mount read-only)
#   /dev-modules/{moduleId}/ — local module builds to install (mount read-only)

FROM felddy/foundryvtt:release

USER root

# Install build tools needed for native npm packages (classic-level requires node-gyp).
# These are removed after npm install to keep the image lean.
RUN if command -v apt-get > /dev/null 2>&1; then \
      apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
      && rm -rf /var/lib/apt/lists/*; \
    elif command -v apk > /dev/null 2>&1; then \
      apk add --no-cache python3 make g++ linux-headers; \
    fi

# Install setup script dependencies and compile TypeScript
WORKDIR /quicksilver/setup
COPY setup/package.json setup/package-lock.json* ./
RUN npm ci

COPY setup/setup.ts setup/tsconfig.json ./
RUN npx tsc

# Remove build tools (compiled .node file statically links LevelDB — no runtime deps)
RUN if command -v apt-get > /dev/null 2>&1; then \
      apt-get purge -y python3 make g++ && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*; \
    elif command -v apk > /dev/null 2>&1; then \
      apk del python3 make g++ linux-headers; \
    fi

# Default telemetry to false — prevents the data-sharing dialog on first run.
RUN node -e "var f='/home/node/set_options.js',fs=require('fs'),c=fs.readFileSync(f,'utf8');fs.writeFileSync(f,c.replace('process.env.FOUNDRY_TELEMETRY || null','false'));"

# Copy patch script (sourced by felddy entrypoint before Foundry starts)
COPY patches/ /quicksilver/patches/
RUN chmod +x /quicksilver/patches/*.sh

# Tell felddy's entrypoint to source our patches after Foundry is installed
ENV CONTAINER_PATCHES=/quicksilver/patches
ENV QUICKSILVER_CONFIG=/foundry-config.json
ENV FOUNDRY_DATA=/data

# Restore the base image's working directory so its ./entrypoint.sh resolves correctly
WORKDIR /home/node
USER node
