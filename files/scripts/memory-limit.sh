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

# For what runs on the host.
e2e_memory=6G
android_memory=6G

# For the app's container, where check, test and build run beside the dev server. The development
# Compose file reads these and sets no limit without them, as on GitHub. Postgres and Electric get
# this much each, about six times what they were seen to use: ending a database is worse than
# ending a run.
app_memory_gb=10
database_memory_gb=2
if [[ -z ${GITHUB_ACTIONS:-} ]]; then
    # Compose's swap limit is for memory and swap together.
    export ACME_APP_MEMORY=${app_memory_gb}g ACME_APP_MEMORY_SWAP=$((app_memory_gb + 1))g
    export ACME_DATABASE_MEMORY=${database_memory_gb}g ACME_DATABASE_MEMORY_SWAP=$((database_memory_gb + 1))g
fi

# Runs a command on the host with at most $1 of memory (8G), or without a limit where systemd
# cannot set one.
run_with_memory_limit() {
    local limit=$1 parent
    shift
    # The scope stays in the slice it was started from, which may have a limit for all agents
    # together. The default OOMPolicy would end the shell below before it can say what happened.
    local -a scope=(systemd-run --user --scope --quiet --collect --slice-inherit
        -p Delegate=memory -p OOMPolicy=continue)
    # Stopping what this was started from, as T3 Code does with an agent, stops the run too.
    parent=$(cut -d: -f3 /proc/self/cgroup 2>/dev/null) || parent=''
    parent=${parent%/run} # The group below, for a run started from another.
    parent=${parent##*/}
    [[ $parent != *.scope && $parent != *.service ]] || scope+=(-p "PartOf=$parent")
    if [[ -n ${GITHUB_ACTIONS:-} ]] || ! "${scope[@]}" true 2>/dev/null; then
        "$@"
        return
    fi
    # Only a process inside can read the count, as the scope goes when its last process ends. But
    # Linux may end any process under the limit, not just the one that grew. So the limit is on a
    # group for the command alone, beside the one that this shell moves to.
    # shellcheck disable=SC2016 # Expanded by the inner shell.
    "${scope[@]}" bash -c '
        limit=$1 swap_limit=$2
        shift 2
        scope=$(</proc/self/cgroup)
        scope=/sys/fs/cgroup${scope#0::}
        if {
            mkdir "$scope/shell" "$scope/run" &&
                echo "$BASHPID" >"$scope/shell/cgroup.procs" &&
                echo +memory >"$scope/cgroup.subtree_control" &&
                echo "$limit" >"$scope/run/memory.max"
        } 2>/dev/null; then
            # Missing where Linux does not count swap.
            { echo "$swap_limit" >"$scope/run/memory.swap.max"; } 2>/dev/null
            (echo "$BASHPID" >"$scope/run/cgroup.procs" && exec "$@")
        else
            "$@"
        fi
        status=$?
        kills=$(sed -n "s/^oom_kill //p" "$scope/run/memory.events" 2>/dev/null)
        if [[ ${kills:-0} != 0 ]]; then
            echo "This run reached its limit of $limit of memory, so Linux ended $kills of its processes. Look for what grew; if it really needs more, raise the limit in scripts/memory-limit.sh." >&2
        fi
        exit "$status"
    ' bash "$limit" "$swap_limit" "$@"
}

# How many processes Linux has ended in the app's container because of its limit.
app_memory_kills() {
    "${compose[@]}" exec -T app sed -n 's/^oom_kill //p' /sys/fs/cgroup/memory.events 2>/dev/null
}

# Says so if the container's limit ended something since app_memory_kills gave $1.
explain_app_memory() {
    local kills id
    if kills=$(app_memory_kills); then
        [[ $kills != "$1" ]] || return 0
    else
        # It ended the container's main process, and the container with it.
        id=$("${compose[@]}" ps -aq app 2>/dev/null) || return 0
        [[ $(docker inspect -f '{{.State.OOMKilled}}' "$id" 2>/dev/null) == true ]] || return 0
        echo "The app's container stopped; start it again with ./scripts/dev.sh up." >&2
    fi
    echo "The app's container reached its limit of $app_memory_gb GB of memory, so Linux ended processes in it. Look for what grew; if it really needs more, raise the limit in scripts/memory-limit.sh." >&2
}

# Runs a command in the app's container, as `docker compose exec -T` with the same arguments,
# and says so if the container's limit is why it failed.
run_in_app() {
    local kills status=0
    kills=$(app_memory_kills) || kills=0
    "${compose[@]}" exec -T "$@" || status=$?
    [[ $status == 0 ]] || explain_app_memory "$kills"
    return "$status"
}
