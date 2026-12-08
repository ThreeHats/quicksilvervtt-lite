#!/usr/bin/env bash
# Posts one message to the pipeline Discord channel. The webhook comes from
# DISCORD_WEBHOOK. A post never pings anyone, and a missing webhook or a failed
# post never fails the job.
set -uo pipefail

msg=${1:?usage: notify-discord.sh <message>}

if [ -z "${DISCORD_WEBHOOK:-}" ]; then
  echo "::notice::DISCORD_WEBHOOK is empty. No Discord post."
  exit 0
fi

body=$(jq -n --arg c "${msg:0:1900}" '{content: $c, allowed_mentions: {parse: []}}')
if ! printf '%s' "$body" | curl -fsS --retry 3 -o /dev/null \
  -H 'Content-Type: application/json' --data-binary @- "$DISCORD_WEBHOOK" 2>/dev/null; then
  echo "::warning::The Discord post failed."
fi
exit 0
