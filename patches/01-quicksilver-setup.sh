#!/usr/bin/env bash
# Quicksilver VTT Lite — world/module/settings setup
# Sourced by felddy/foundryvtt entrypoint via CONTAINER_PATCHES

# Fetch license key from felddy's authenticated session (written before patches run).
# This lets us sign the license without requiring FOUNDRY_LICENSE_KEY in .env.
if [ -z "${FOUNDRY_LICENSE_KEY:-}" ] && [ -f /tmp/cookiejar.json ]; then
  fetched_key=$(node /home/node/get_license.js --log-level=warn /tmp/cookiejar.json 2>/dev/null) || true
  if echo "$fetched_key" | grep -qE '^[A-Z0-9]{24}$'; then
    export FOUNDRY_LICENSE_KEY="$fetched_key"
    echo "[quicksilver] Fetched license key from authenticated session"
  fi
fi

# License signing runs every startup (idempotent — skips if already signed)
node /quicksilver/setup/dist/setup.js --sign-only

# Full world/system/module setup runs only once
if [ -f "/data/.quicksilver-setup-done" ]; then
  echo "[quicksilver] Setup already complete, skipping"
  return 0 2>/dev/null || exit 0
fi

echo "[quicksilver] Running world setup..."

if ! node /quicksilver/setup/dist/setup.js; then
  echo "[quicksilver] Setup script failed — aborting Foundry startup"
  return 1 2>/dev/null || exit 1
fi

touch /data/.quicksilver-setup-done
echo "[quicksilver] Setup marker written"
