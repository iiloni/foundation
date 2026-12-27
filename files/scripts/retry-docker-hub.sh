#!/usr/bin/env bash
# Runs a command, and runs it again when it failed on a download from Docker Hub. CI uses it for
# the steps that fetch images: `scripts/retry-docker-hub.sh docker compose pull`. The command must
# be safe to repeat. Every other failure ends it at once.
set -euo pipefail

tries=4

# Docker ends with the error it failed on. Only that line counts: BuildKit also logs the
# downloads it repeated by itself, which say nothing about a build that broke later.
# Some errors of an image download don't name the registry.
hub='docker\.(io|com)|failed to copy|download failed after attempts|received unexpected HTTP status'
hub+='|short read: expected|failed to read expected number of bytes|error from registry'
network=': (403|429|5[0-9][0-9]) |toomanyrequests|EOF|time(d )?out|deadline exceeded|request canceled'
network+='|connection (reset|refused|closed)|broken pipe|unreachable|no route to host|no such host'
network+='|connection lost|transport connection broken|closed network connection|stream error|GOAWAY'
network+='|server misbehaving|failure in name resolution|TLS handshake'
network+='|server closed idle connection|bad record MAC|error from registry: (unavailable|retry-after)'
# The registry's own answer, which Docker puts on a line of its own after the error.
answer='^(unavailable|toomanyrequests|unknown)(:|$)'

log=$(mktemp)
trap 'rm -f "$log"' EXIT

for ((try = 1; ; try++)); do
    status=0
    "$@" 2>&1 | tee "$log" || status=$?
    [[ $status -ne 0 ]] || exit 0

    error=$(grep -v '^[[:space:]]*$' "$log" | tail -n 2 || true)
    last=${error##*$'\n'}
    [[ $last =~ $answer ]] || error=$last
    if ((try == tries)) || ! grep -Eq "$hub" <<< "$error" || ! grep -Eq "$network" <<< "$error"; then
        exit "$status"
    fi
    pause=$((5 * 2 ** try))
    echo "::warning::A download from Docker Hub failed. Trying again in $pause seconds ($((try + 1))/$tries): $*"
    sleep "$pause"
done
