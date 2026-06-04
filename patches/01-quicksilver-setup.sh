#!/usr/bin/env bash
# Quicksilver VTT Lite — world/module/settings setup
# Sourced by felddy/foundryvtt entrypoint via CONTAINER_PATCHES, which runs only
# after a (re)install completes. setup.js is fully idempotent, so it is safe to
# run on every invocation: each step skips work that is already done.

# Patches are sourced by felddy's entrypoint with cwd = the felddy home directory
# (/home/foundry on v12-era bases, /home/node on v13+), so felddy's helpers and the
# Foundry install are addressed relative to $PWD instead of a hardcoded home.

# Fetch the license key from felddy's authenticated session (cookiejar is written
# before patches run) so the EULA can be signed without FOUNDRY_LICENSE_KEY in .env.
# The cookiejar moved between felddy generations: ./cookiejar.json (v12-era,
# cwd-relative) → /tmp/cookiejar.json (v13+).
if [ -z "${FOUNDRY_LICENSE_KEY:-}" ] && [ -f ./get_license.js ]; then
  for qs_cookiejar in /tmp/cookiejar.json ./cookiejar.json; do
    [ -f "$qs_cookiejar" ] || continue
    fetched_key=$(node ./get_license.js --log-level=warn "$qs_cookiejar" 2>/dev/null) || true
    if echo "$fetched_key" | grep -qE '^[A-Z0-9]{24}$'; then
      export FOUNDRY_LICENSE_KEY="$fetched_key"
      echo "[quicksilver] Fetched license key from authenticated session"
      break
    fi
  done
fi

export FOUNDRY_APP_DIR="${FOUNDRY_APP_DIR:-$PWD/resources/app}"

if ! node /quicksilver/setup/dist/setup.js; then
  echo "[quicksilver] Setup failed — aborting Foundry startup"
  return 1 2>/dev/null || exit 1
fi
