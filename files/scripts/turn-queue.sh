# shellcheck shell=bash
# The host-wide queue for heavy test and build runs. Sourced by dev.sh, which sets
# `repo_root`. The lock files and the order they are taken in are a contract between every
# repo on the host, Fetch's own implementation included: see docs/turn-queue.md in
# iiloni/foundation before changing either.

# What a run needs to have available before it starts, in MB: what it was measured to grow by, and
# a margin. $1 is the run as its slot describes it. DEV_RUN_MEMORY_MB overrides it for all, and 0
# turns the check off.
run_memory_mb() {
    case $1 in
        test*) echo "${DEV_RUN_MEMORY_MB:-4096}" ;;
        # A full one grew by up to 3.6 GB for 95% of the time, and by 5.6 GB for a moment (FND-24).
        e2e*) echo "${DEV_RUN_MEMORY_MB:-5120}" ;;
        # It held 3.6 GB once it had started and 5.9 GB after using an app 24 times (FND-19).
        *emulator) echo "${DEV_RUN_MEMORY_MB:-7168}" ;;
        *) echo "${DEV_RUN_MEMORY_MB:-6144}" ;;
    esac
}
# Free swap absorbs a run that grows further than that. Whatever is missing from this much swap
# has to be available in memory instead.
run_swap_mb=1024
# A smaller machine may never have that much, so a run asks for this share of it at most.
run_memory_share=4
# Seconds until a run has grown to what it needs. Of those measured, the slowest check took 161.
memory_settle=180
# Seconds between looks, between reminders, and until a run gives up.
memory_poll=5 memory_remind=300 memory_limit=1800
meminfo=/proc/meminfo

# Whether there is memory for the run $1. Sets memory_free, memory_needed and memory_starting.
# Runs that began within memory_settle have yet to grow, so each has its need set aside:
# otherwise several would start on the same free memory. What a run already uses is no longer
# available either, so less is set aside the older it is, rather than count that twice.
# $2 is the slot this run holds, if any.
has_run_memory() {
    local key value inode began path now total=0 swap=0 cushion=0 share need left held
    need=$(run_memory_mb "$1")
    # On GitHub a run has the machine to itself.
    [[ -r $meminfo && -z ${GITHUB_ACTIONS:-} && $need != 0 ]] || return 0
    memory_free=
    while read -r key value _; do
        case $key in
            MemTotal:) total=$((value / 1024)) ;;
            MemAvailable:) memory_free=$((value / 1024)) ;;
            SwapFree:) swap=$((value / 1024)) ;;
        esac
    done <"$meminfo"
    [[ -n $memory_free ]] || return 0
    ((swap >= run_swap_mb)) || cushion=$((run_swap_mb - swap))
    share=$((total / run_memory_share))
    memory_needed=$((need + cushion < share ? need + cushion : share))
    memory_starting=0
    # This tells which slots are held without taking them, which only the gate's holder may.
    held=$(</proc/locks)
    printf -v now '%(%s)T' -1
    while read -r inode began path; do
        [[ $held == *"$turn_device:$inode "* ]] || continue
        left=$((began + memory_settle - now))
        ((left > 0)) || continue
        ((left < memory_settle)) || left=$memory_settle
        need=$(run_memory_mb "$(<"$path")")
        memory_needed=$((memory_needed + (need < share ? need : share) * left / memory_settle))
        memory_starting=$((memory_starting + 1))
    done < <(find "$turn_dir" -name 'slot-[0-9]*.lock' ! -name "slot-${2:-none}.lock" \
        -newermt "$memory_settle seconds ago" -printf '%i %Ts %p\n')
    ((memory_free >= memory_needed))
}

# The device that $1 is on, as /proc/locks names it before an inode: each device numbers its own.
# On Btrfs, stat gives another one. Prints nothing if it cannot tell, and then the inode has to do.
lock_device() {
    local device
    device=$(findmnt -no MAJ:MIN -T "$1" 2>/dev/null) || return 0
    # Of several mounted on the same place, the last one is seen.
    [[ ${device##*$'\n'} =~ ([0-9]+):([0-9]+) ]] || return 0
    printf ' %02x:%02x' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
}

# Waits until there is memory for a run. Called with nothing held but the checkout's own lock,
# so other repos' runs pass. memory_waited adds up over the times a run comes back here.
wait_for_memory() {
    local state
    until has_run_memory "$1"; do
        state="$memory_free MB is available and it needs $memory_needed MB"
        ((memory_starting == 0)) || state+=", as $memory_starting just started"
        if ((memory_waited >= memory_limit)); then
            echo "Gave up on $1 after waiting $((memory_waited / 60)) minutes for memory: $state." >&2
            echo "Stop stacks, emulators or builds nobody needs and try again. DEV_RUN_MEMORY_MB sets how much a run waits for, and 0 turns this off." >&2
            return 1
        fi
        if ((memory_waited >= memory_told)); then
            echo "Waiting for memory to run $1, for at most $((memory_limit / 60)) minutes: $state."
            memory_told=$((memory_waited + memory_remind))
        fi
        sleep "$memory_poll"
        memory_waited=$((memory_waited + memory_poll))
    done
}

# Sets turn_dir, creating it if needed, and turn_device.
find_turns() {
    if [[ ! ${DEV_RUN_MEMORY_MB:-0} =~ ^(0|[1-9][0-9]{0,8})$ ]]; then
        echo "DEV_RUN_MEMORY_MB must be a number of megabytes, or 0 to start without looking at memory." >&2
        return 2
    fi
    turn_dir=${DEV_TURN_DIR:-${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/dev-turn-slots-$(id -u)}
    mkdir -p -m 700 "$turn_dir" || return
    if [[ ! -O $turn_dir ]]; then
        echo "$turn_dir belongs to another user; set DEV_TURN_DIR to a directory of your own." >&2
        return 2
    fi
    turn_device=$(lock_device "$turn_dir")
}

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
    local slots setting turn_dir turn_device checkout lock slot status
    local memory_free memory_needed memory_starting memory_waited=0 memory_told=0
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

    find_turns || return

    checkout=$(git -C "$repo_root" rev-parse --absolute-git-dir)
    exec 8>>"$checkout/acme-turn.lock"
    if ! flock -n 8; then
        echo "Waiting for another run in $repo_root."
        flock 8
    fi

    # Memory can go to something else while a run queues, so it looks again once it has a slot.
    # Only the gate's holder does, one at a time, and it gives both back rather than wait there.
    while :; do
        wait_for_memory "$1" || return
        wait_for_slot "$1" || return
        if has_run_memory "$1" "$slot"; then
            echo "$1 in $repo_root since $(date +%H:%M)" >"$lock"
            # Let the next run in line take the head of the queue.
            exec 7>&-
            return 0
        fi
        exec 9>&- 7>&-
        # Say so at once: the last message was about the queue.
        memory_told=$memory_waited
    done
}

# Takes the gate and then a free slot, and returns holding both.
wait_for_slot() {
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
