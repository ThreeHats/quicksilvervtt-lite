#!/bin/sh
# Quicksilver VTT Lite — entrypoint wrapper for Docker-secrets support.
#
# Implements the standard *_FILE convention: for each credential variable, a
# companion FOUNDRY_*_FILE variable may point at a file (typically a Docker
# secret under /run/secrets) whose contents become the variable's value. The
# felddy base image only supports a single JSON secret at
# /run/secrets/config.json; this wrapper adds the per-variable file convention
# on top, then hands off to felddy's own entrypoint untouched.
#
# Runs before felddy's entrypoint so the resolved values are visible to the
# credential-driven download/login steps as well as to the quicksilver setup
# patch. cwd is the felddy home directory (differs between felddy generations),
# so the hand-off uses the same relative ./entrypoint.sh path felddy declares.
#
# POSIX sh, not bash: the v11/v12-era felddy bases are Alpine and ship no bash.

set -eu

# file_env VAR — if VAR_FILE is set, load VAR from that file.
# Mirrors the convention used by the official Docker library images:
# setting both VAR and VAR_FILE is an error, and trailing newlines are
# stripped (secrets created from `echo` or text editors end with one).
file_env() {
  var="$1"
  file_var="${var}_FILE"
  eval "file=\${${file_var}:-}"

  [ -n "${file}" ] || return 0

  eval "current=\${${var}:-}"
  if [ -n "${current}" ]; then
    echo "[quicksilver] Error: both ${var} and ${file_var} are set (but are exclusive)" >&2
    exit 1
  fi
  if [ ! -r "${file}" ]; then
    echo "[quicksilver] Error: ${file_var} points to '${file}', which is not a readable file" >&2
    exit 1
  fi

  value=$(cat "${file}")
  export "${var}=${value}"
  unset "${file_var}"
  echo "[quicksilver] Loaded ${var} from ${file}"
}

# Every credential/secret variable felddy's entrypoint consumes.
for var_name in \
  FOUNDRY_USERNAME \
  FOUNDRY_PASSWORD \
  FOUNDRY_ADMIN_KEY \
  FOUNDRY_LICENSE_KEY \
  FOUNDRY_PASSWORD_SALT \
  FOUNDRY_SERVICE_KEY; do
  file_env "${var_name}"
done

# Offline-capable, concurrency-safe release caching.
#
# felddy resolves the download URL from foundryvtt.com *before* consulting the
# cache, so a warm cache alone still trips the release endpoint's rate limit
# when several containers boot at once. felddy does honour FOUNDRY_RELEASE_URL
# (and then skips the fetch), and it applies a real FOUNDRY_LICENSE_KEY locally
# with no network call — so a cached zip plus a license key can boot fully
# offline. felddy also writes CACHEDIR.TAG (and, on v14, backoff_state.json) at
# the cache root; when per-version containers running as different uids share
# one cache directory those writes collide, so each version gets its own subdir.
quicksilver_release_cache() {
  # Respect felddy's cache switch: empty means "disabled", unset means "default".
  [ -n "${CONTAINER_CACHE:-}" ] || return 0
  [ -n "${FOUNDRY_VERSION:-}" ] || return 0

  case "${CONTAINER_CACHE}" in
    */"${FOUNDRY_VERSION}") ;;
    *) CONTAINER_CACHE="${CONTAINER_CACHE%/}/${FOUNDRY_VERSION}" ;;
  esac
  export CONTAINER_CACHE
  mkdir -p "${CONTAINER_CACHE}" 2>/dev/null || true

  zip="${CONTAINER_CACHE}/foundryvtt-${FOUNDRY_VERSION}.zip"

  # Warm cache: hand felddy a file:// URL so it never calls the release endpoint.
  if [ -z "${FOUNDRY_RELEASE_URL:-}" ] && [ -s "${zip}" ]; then
    export FOUNDRY_RELEASE_URL="file://${zip}"
    echo "[quicksilver] Cached release present; booting offline from ${zip}"
  fi

  # With the release offline and a license that needs no network (a real key, or
  # one already signed on the data volume), drop the account credentials so
  # felddy skips the login endpoint too — a fully network-free boot.
  [ -n "${FOUNDRY_RELEASE_URL:-}" ] || return 0
  license_key="${FOUNDRY_LICENSE_KEY:-}"
  if [ "${#license_key}" -ge 24 ] || [ -f "${FOUNDRY_DATA:-/data}/Config/license.json" ]; then
    if [ -n "${FOUNDRY_USERNAME:-}" ] || [ -n "${FOUNDRY_PASSWORD:-}" ]; then
      unset FOUNDRY_USERNAME FOUNDRY_PASSWORD
      echo "[quicksilver] License available offline; skipping foundryvtt.com login"
    fi
  fi
}

quicksilver_release_cache

exec ./entrypoint.sh "$@"
