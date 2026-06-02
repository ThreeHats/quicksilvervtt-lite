#!/usr/bin/env bash
# Quicksilver VTT Lite — world/module/settings setup
# Sourced by felddy/foundryvtt entrypoint via CONTAINER_PATCHES, which runs only
# after a (re)install completes. setup.js is fully idempotent, so it is safe to
# run on every invocation: each step skips work that is already done.

# Fetch the license key from felddy's authenticated session (cookiejar is written
# before patches run) so the EULA can be signed without FOUNDRY_LICENSE_KEY in .env.
if [ -z "${FOUNDRY_LICENSE_KEY:-}" ] && [ -f /tmp/cookiejar.json ]; then
  fetched_key=$(node /home/node/get_license.js --log-level=warn /tmp/cookiejar.json 2>/dev/null) || true
  if echo "$fetched_key" | grep -qE '^[A-Z0-9]{24}$'; then
    export FOUNDRY_LICENSE_KEY="$fetched_key"
    echo "[quicksilver] Fetched license key from authenticated session"
  fi
fi

if ! node /quicksilver/setup/dist/setup.js; then
  echo "[quicksilver] Setup failed — aborting Foundry startup"
  return 1 2>/dev/null || exit 1
fi
