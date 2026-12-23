# shellcheck shell=bash
# The host-wide queue for heavy test and build runs. Sourced by dev.sh, which sets
# `repo_root`. The lock files and the order they are taken in are a contract between every
# repo on the host, Fetch's own implementation included: see docs/turn-queue.md in
# iiloni/foundation before changing either.

# Tests and builds from several checkouts at once exhaust the machine, so they take turns.
# Runs on one checkout go one at a time (e2e recreates its app), then each claims a slot in
# the pool every companion repo shares. Waiters queue on one gate lock, so the earliest takes
# the next free slot. The descriptors stay open until the script exits. Never unlink the lock
# files: a waiter could still be locking the original inode.
wait_for_turn() {
    if ! command -v flock >/dev/null; then
        echo "flock not found; running $1 without waiting for other worktrees." >&2
        return
    fi
    local slots setting turn_dir checkout lock slot status
    if [[ -n ${ACME_TEST_SLOTS+x} ]]; then
        slots=$ACME_TEST_SLOTS setting=ACME_TEST_SLOTS
    elif [[ -n ${DEV_TEST_SLOTS+x} ]]; then
        slots=$DEV_TEST_SLOTS setting=DEV_TEST_SLOTS
    else
        setting="The detected slot count"
        slots=$(node -p 'const os = require("node:os"); os.cpus().length >= 12 && os.totalmem() >= 24 * 1024 ** 3 ? Math.min(4, Math.floor(os.cpus().length / 4)) : 1' 2>/dev/null) || slots=1
    fi
    if [[ ! $slots =~ ^[1-9][0-9]*$ ]] || ! [ "$slots" -gt 0 ] 2>/dev/null; then
        echo "$setting must be a positive integer (ACME_TEST_SLOTS takes precedence over DEV_TEST_SLOTS)." >&2
        return 2
    fi

    turn_dir=${DEV_TURN_DIR:-${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/dev-turn-slots-$(id -u)}
    mkdir -p -m 700 "$turn_dir"
    if [[ ! -O $turn_dir ]]; then
        echo "$turn_dir belongs to another user; set DEV_TURN_DIR to a directory of your own." >&2
        return 2
    fi

    checkout=$(git -C "$repo_root" rev-parse --absolute-git-dir)
    exec 8>>"$checkout/acme-turn.lock"
    if ! flock -n 8; then
        echo "Waiting for another run in $repo_root."
        flock 8
    fi

    exec 7>>"$turn_dir/queue.lock"
    if ! flock -n 7; then
        echo "Queued behind earlier runs for a dev test slot."
        flock 7
    fi
    local announced=false holders=()
    while :; do
        for ((slot=1; slot<=slots; slot++)); do
            lock="$turn_dir/slot-$slot.lock"
            exec 9>>"$lock"
            if flock -n 9; then
                echo "$1 in $repo_root since $(date +%H:%M)" >"$lock"
                # Let the next run in line take the head of the queue.
                exec 7>&-
                return 0
            else
                status=$?
                [[ $status == 1 ]] || return "$status"
            fi
            exec 9>&-
            if ! $announced; then
                holders+=("  Slot $slot: $(<"$lock")")
            fi
        done
        if ! $announced; then
            echo "Waiting for a free dev test slot. Active runs:"
            printf '%s\n' "${holders[@]}"
            announced=true
        fi
        sleep 1
    done
}
