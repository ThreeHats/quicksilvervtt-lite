#!/usr/bin/env bash
# Quicksilver VTT Lite — scheduled world backups + asset bloat tracking.
# Sourced by felddy's entrypoint after setup, before Foundry launches. If either
# job is enabled in foundry-config.json, this backgrounds a scheduler loop that
# wakes on an interval and runs whatever is due. The loop is a child of the
# Foundry process, so it lives for the container's lifetime; each cycle is a
# fresh `node backup.js --once`, so a crashed cycle can't wedge the scheduler.

if node /quicksilver/setup/dist/backup.js --enabled 2>/dev/null; then
  qs_interval=$(node /quicksilver/setup/dist/backup.js --interval 2>/dev/null || echo 600)
  echo "[quicksilver] Maintenance scheduler enabled (checking every ${qs_interval}s)"
  (
    while true; do
      node /quicksilver/setup/dist/backup.js --once || echo "[quicksilver] Maintenance cycle failed"
      sleep "$qs_interval"
    done
  ) &
fi
