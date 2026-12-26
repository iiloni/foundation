# shellcheck shell=bash
# Gives each heavy run a memory limit of its own, so that one that grows without end is ended
# before it takes the memory of everything else on the machine. Sourced by dev.sh, which sets
# `compose` before it calls the functions for the container. The limits are well above what runs
# were measured to need (FND-18), so raise one that ends a good run.
#
# A Gradle daemon outlives the run that started it and keeps its limit, so every build that may
# reuse it has to fit: today the web apps' own. Fetch's never do, as its Gradle version and JVM
# arguments differ.
#
# Swap is held in memory (zram) on the development server, so a run may move only 1 GB there:
# enough for what it no longer uses, too little to fill it for everyone.
swap_limit=1G

# For what runs on the host. The browsers of a full e2e with four workers reached 5.1 GB for a
# moment, and stayed below 3 GB for 95% of the run (FND-24).
e2e_memory=8G
android_memory=6G
# An emulator without a window grows for as long as it is used: from 3.6 GB at first to 5.9 GB after
# opening an app and swiping in it 24 times (FND-19). At that rate this is enough for about 40.
emulator_memory=8G

# For the app's container, where check, test and build run beside the dev server. The development
# Compose file reads these and sets no limit without them, as on GitHub. Postgres and Electric get
# this much each, over three times the most that either was seen to use (Postgres, 1.2 GB in a full
# check): ending a database is worse than ending a run.
app_memory_gb=10
database_memory_gb=4
if [[ -z ${GITHUB_ACTIONS:-} ]]; then
    # Compose's swap limit is for memory and swap together.
    export ACME_APP_MEMORY=${app_memory_gb}g ACME_APP_MEMORY_SWAP=$((app_memory_gb + 1))g
    export ACME_DATABASE_MEMORY=${database_memory_gb}g ACME_DATABASE_MEMORY_SWAP=$((database_memory_gb + 1))g
fi

# Node takes a memory limit for the size of the machine, and halves its heap to 2 GB under these.
# A process that needs more would fail long before the limit, with an error of its own. This prints
# NODE_OPTIONS with the heap that Node has without a limit: 4 GB from 15 GB of memory. On a smaller
# machine it is no more than 2 GB anyway. $1 is what is set already, which goes before this.
node_options() {
    local heap=''
    if [[ -z ${GITHUB_ACTIONS:-} ]] && (($(getconf _PHYS_PAGES) * $(getconf PAGE_SIZE) >= 15 * 1024 ** 3)); then
        heap=--max-old-space-size=4096
    fi
    echo "$heap${heap:+${1:+ }}$1"
}

# Runs a command on the host with at most $1 of memory (8G), or without a limit where one cannot be
# set. It says why if the machine has systemd.
run_with_memory_limit() {
    local limit=$1 parent error
    shift
    # The scope stays in the slice it was started from, which may have a limit for all agents
    # together. The default OOMPolicy would end the shell below before it can say what happened.
    local -a scope=(systemd-run --user --scope --quiet --collect --slice-inherit
        -p Delegate=memory -p OOMPolicy=continue)
    # Since version 254, systemd-run would also replace ${these} in the command.
    [[ $(systemd-run --help 2>/dev/null) != *--expand-environment* ]] || scope+=(--expand-environment=no)
    # Stopping what this was started from, as T3 Code does with an agent, stops the run too.
    parent=$(cut -d: -f3 /proc/self/cgroup 2>/dev/null) || parent=''
    parent=${parent%/run} # The group below, for a run started from another.
    parent=${parent##*/}
    [[ $parent != *.scope && $parent != *.service ]] || scope+=(-p "PartOf=${parent//\\/\\\\}") # It unescapes the name.
    if [[ -n ${GITHUB_ACTIONS:-} ]] || ! error=$("${scope[@]}" true 2>&1); then
        if [[ -z ${GITHUB_ACTIONS:-} && -d /run/systemd/system ]] && command -v systemd-run >/dev/null; then
            error=${error//$'\n'/ }
            echo "This run has no memory limit, as systemd-run failed: ${error:-it gave no reason}" >&2
        fi
        "$@"
        return
    fi
    # Only a process inside can read the count, as the scope goes when its last process ends. But
    # Linux may end any process under the limit, not just the one that grew. So the limit is on a
    # group for the command alone, beside the one that this shell moves to.
    # shellcheck disable=SC2016 # Expanded by the inner shell.
    NODE_OPTIONS=$(node_options "${NODE_OPTIONS:-}") "${scope[@]}" bash -c '
        limit=$1 swap_limit=$2
        shift 2
        scope=$(</proc/self/cgroup)
        scope=/sys/fs/cgroup${scope#0::}
        put() { echo "$1" >"$2"; }
        # Linux refuses this while a process is in the scope itself, and may still count one that
        # ended there, such as mkdir, for a moment after its parent heard that it did (FND-27).
        enable_limits() {
            local try
            for ((try = 0; try < 100; try++)); do
                error=$(LC_ALL=C; put +memory "$scope/cgroup.subtree_control" 2>&1) && return
                [[ $error == *busy ]] || break
                sleep 0.02
            done
            return 1
        }
        if error=$(mkdir "$scope/shell" "$scope/run" 2>&1) &&
            error=$(put "$$" "$scope/shell/cgroup.procs" 2>&1) &&
            enable_limits &&
            error=$(put "$limit" "$scope/run/memory.max" 2>&1); then
            # Missing where Linux does not count swap.
            { echo "$swap_limit" >"$scope/run/memory.swap.max"; } 2>/dev/null
            (echo "$BASHPID" >"$scope/run/cgroup.procs" && exec "$@")
        else
            echo "This run has no memory limit, as Linux refused to set one: ${error##*$'\''\n'\''}" >&2
            "$@"
        fi
        status=$?
        kills=$(sed -n "s/^oom_kill //p" "$scope/run/memory.events" 2>/dev/null)
        # How often this limit was reached, and not one around it or inside the run.
        reached=$(sed -n "s/^oom //p" "$scope/run/memory.events.local" 2>/dev/null)
        if [[ ${kills:-0} != 0 && $reached == 0 ]]; then
            echo "Linux ended $kills of the processes of this run to free memory, but not because of its own limit of $limit: the machine ran out, or another limit was reached. Try again when more memory is free." >&2
        elif [[ ${kills:-0} != 0 ]]; then
            echo "This run reached its limit of $limit of memory, so Linux ended $kills of its processes. Look for what grew; if it really needs more, raise the limit in scripts/memory-limit.sh." >&2
        fi
        exit "$status"
    ' bash "$limit" "$swap_limit" "$@"
}

# How many processes Linux has ended in the app's container, and how often the container reached
# its limit. The second tells whether that limit was why. Fails if either cannot be read.
app_memory_kills() {
    local counts
    # shellcheck disable=SC2016 # Expanded in the container.
    counts=$("${compose[@]}" exec -T app sh -c 'cd /sys/fs/cgroup &&
        echo $(sed -n "s/^oom_kill //p" memory.events) $(sed -n "s/^oom //p" memory.events.local)' 2>/dev/null)
    [[ $counts =~ ^[0-9]+\ [0-9]+$ ]] || return
    echo "$counts"
}

# Says so if Linux ended something in the app's container since app_memory_kills gave $1: 0 for a
# new container, and nothing if it failed.
explain_app_memory() {
    local counts id kills reached kills_before reached_before
    if counts=$(app_memory_kills); then
        # Without an earlier count, those may be from before.
        [[ -n $1 ]] || return 0
        read -r kills reached <<<"$counts"
        read -r kills_before reached_before <<<"$1"
        # Lower counts are those of a container that is new since.
        ((kills >= kills_before)) || kills_before=0 reached_before=0
        ((kills > kills_before)) || return 0
        if [[ $reached == "${reached_before:-0}" ]]; then
            echo "Linux ended processes in the app's container to free memory, but not because of its limit of $app_memory_gb GB: the machine ran out, or another limit was reached. Try again when more memory is free." >&2
            return
        fi
        echo "The app's container reached its limit of $app_memory_gb GB of memory, so Linux ended processes in it. Look for what grew; if it really needs more, raise the limit in scripts/memory-limit.sh." >&2
        return
    fi
    # Perhaps it ended the container's main process, and the container with it. Its counts are gone.
    id=$("${compose[@]}" ps -aq app 2>/dev/null) || return 0
    # Docker says OOMKilled for any process in it, so its main one has to have been killed too.
    [[ $(docker inspect -f '{{.State.Running}} {{.State.OOMKilled}} {{.State.ExitCode}}' "$id" 2>/dev/null) == 'false true 137' ]] || return 0
    echo "The app's container stopped; start it again with ./scripts/dev.sh up." >&2
    echo "Linux ended it to free memory: it reached its limit of $app_memory_gb GB, or the machine ran out. If it was the limit, look for what grew." >&2
}

# Runs a command in the app's container, as `docker compose exec -T` with the same arguments,
# and says so if running out of memory is why it failed.
run_in_app() {
    local kills options status=0
    kills=$(app_memory_kills) || kills=
    options=$("${compose[@]}" exec -T app printenv NODE_OPTIONS 2>/dev/null) || options=
    options=$(node_options "$options")
    "${compose[@]}" exec -T ${options:+-e "NODE_OPTIONS=$options"} "$@" || status=$?
    [[ $status == 0 ]] || explain_app_memory "$kills"
    return "$status"
}
