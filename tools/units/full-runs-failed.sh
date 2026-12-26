#!/usr/bin/env bash
# Tells the orchestrator that tools/watch-full-runs.ts failed. It uses nothing of that tool, so
# that whatever broke it can't silence this. One failed check is often GitHub being briefly
# unavailable, so it waits until none has succeeded for 40 minutes. At most one message every 6 hours.
set -euo pipefail

state=${XDG_STATE_HOME:-$HOME/.local/state}/foundation
stamp=$state/full-runs-told
mkdir -p "$state"
[[ -z "$(find "$state/full-runs-ok" -mmin -40 2>/dev/null)" ]] || exit 0
[[ -z "$(find "$stamp" -mmin -360 2>/dev/null)" ]] || exit 0

# A message to a thread that waits for an answer would become that answer. The next check, 15
# minutes later, tries again.
shown=$(t3 thread show --messages 1 --json "$ALERT_THREAD")
if ! grep -Eq '"pendingRequestCount": ?0\b' <<< "$shown"; then
  echo "$ALERT_THREAD waits for an answer, so it can't be told yet."
  exit 0
fi

log=$(journalctl --user --unit full-runs.service --lines 15 --output cat 2>&1 | cut -c1-500 || true)
t3 thread send "$ALERT_THREAD" "The check of the scheduled full runs on main failed on $(hostname -s). Until it works, a failed full run may go unnoticed. Releases stay blocked by themselves. Its last lines:

$log"
touch "$stamp"
