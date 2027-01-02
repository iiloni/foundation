#!/usr/bin/env bash
# Picks the Android device `./scripts/dev.sh android` installs on, and installs the bundled
# app there, sending only what changed. Sourced by dev.sh, which keeps the app's ports,
# channel and build steps. Run by itself, it starts and stops this checkout's own emulator: see
# the second half.
#
# Agents run this too, on a host where someone's own phone is often connected. So a device is
# only ever picked for a person at a terminal: anyone else passes its whole serial, and so does an
# agent that has a terminal. And an emulator is never picked for anybody, because it usually belongs
# to an agent that is using it.

# "<serial> (<model>)" for each serial, one per line, with what is wrong with those that are
# not ready. Reads android_select_device's models and states.
android_describe() {
    local serial state
    for serial; do
        state=${states[$serial]}
        case "$state" in
            device) state='' ;;
            unauthorized) state=': unauthorized, so accept the debugging prompt on its screen' ;;
            offline) state=': offline, so reconnect it' ;;
            *) state=": $state" ;;
        esac
        printf '  %s%s%s\n' "$serial" "${models[$serial]:+ (${models[$serial]})}" "$state"
    done
}

# Asks which of the given serials to use and sets target to it: one keystroke, or a line once
# there are ten.
android_pick_device() {
    local choice line i=0
    local -a read_args=()
    (($# > 9)) || read_args=(-n 1)
    echo "Pick a device:" >&2
    while IFS= read -r line; do
        echo "  $((++i))) ${line#  }" >&2
    done < <(android_describe "$@")
    while :; do
        # Reading a single key, bash gets Ctrl+D as a character rather than the end of input.
        if ! read -r "${read_args[@]}" -p "Device [1-$#]: " choice || [[ $choice == $'\004' ]]; then
            echo >&2
            echo "No device picked." >&2
            return 1
        fi
        (($# > 9)) || echo >&2
        # A key such as Delete arrives as Escape and more, which can include a digit.
        if [[ $choice == $'\e' ]]; then
            while read -r -n 1 -t 0.05; do :; done
        fi
        if [[ $choice =~ ^[1-9][0-9]?$ ]] && ((choice <= $#)); then
            target=${!choice}
            return 0
        fi
        echo "Pick a number from 1 to $#, or Ctrl+C to stop." >&2
    done
}

# Whether an agent runs this, or anyone without a terminal, so that nobody can be asked.
android_is_unattended() {
    [[ ! -t 0 || ! -t 2 || -n ${AI_AGENT:-}${CLAUDECODE:-}${CODEX_THREAD_ID:-}${ANTIGRAVITY_AGENT:-} ]]
}

# Exports ANDROID_SERIAL, which adb reads, as the device that $1 (--target) or else
# ANDROID_SERIAL names: a serial, or else, for a person at a terminal, the only device with a
# serial that starts with it or a model or device name that contains it. With neither set, that
# person gets the only physical device or is asked. Anyone else, or an agent, gets the list and an
# error: the name of an emulator can also be that of someone's phone.
android_select_device() {
    local target=${1:-${ANDROID_SERIAL:-}} wanted wanted_name listing serial state model name product
    local is_whole=false
    local -a physical=() emulators=() waiting=() matches=() waiting_matches=()
    local -A models=() states=()
    if ! command -v adb >/dev/null; then
        echo "adb not found; install Android platform-tools." >&2
        return 1
    fi
    listing=$(adb devices -l) || return 1
    wanted=${target,,}
    # adb prints the spaces in a name as underscores.
    wanted_name=${wanted// /_}
    # A whole address must not also match a longer one, which is another device's.
    [[ ! $wanted =~ ^[0-9]+(\.[0-9]+){3}$ ]] || wanted+=:
    # Nor may a whole port match a longer one. No serial contains the character added here.
    [[ ! $wanted =~ ^(\[[^]]*\]|[^:]*):[0-9]+$ ]] || wanted+='|'
    while IFS='|' read -r serial state model name product; do
        models[$serial]=$model
        states[$serial]=$state
        if [[ $state != device ]]; then
            waiting+=("$serial")
        # An emulator reached over the network has an address for a serial. Genymotion calls its
        # devices vbox86, and Cuttlefish vsoc_ and the architecture.
        elif [[ $serial == emulator-* || ${model,,} == *android_sdk* || $product == *sdk_* || $name == emu* || $name == generic* || $name == vbox86* || $name == vsoc_* ]]; then
            emulators+=("$serial")
        else
            physical+=("$serial")
        fi
        if [[ "${serial,,}|" == "$wanted"* || ${model,,} == *"$wanted_name"* || ${name,,} == *"$wanted_name"* ]]; then
            if [[ $state == device ]]; then matches+=("$serial"); else waiting_matches+=("$serial"); fi
        fi
    done < <(awk '/^List of devices/ { listed = 1; next }
        listed && NF > 1 {
            # A serial can contain spaces: adb numbers a wireless device it finds twice.
            for (at = 2; at < NF && $at !~ /^(device|offline|unauthorized|authorizing|connecting|recovery|rescue|sideload|bootloader|host|detached|no)$/; at++);
            if (at == NF && $at ~ /:/) at = 2
            serial = $1
            for (i = 2; i < at; i++) serial = serial " " $i
            state = $at == "no" ? "no permissions" : $at
            model = name = product = ""
            for (i = at + 1; i <= NF; i++) {
                if ($i ~ /^model:/) model = substr($i, 7)
                if ($i ~ /^device:/) name = substr($i, 8)
                if ($i ~ /^product:/) product = substr($i, 9)
            }
            print serial "|" state "|" model "|" name "|" product
        }' <<<"$listing")
    local -a ready=("${physical[@]}" "${emulators[@]}")

    if ((${#states[@]} == 0)); then
        echo "No Android device connected. Plug in over USB or run 'adb connect <ip>:<port>'." >&2
        return 1
    fi
    if [[ -n $target ]]; then
        # A whole serial names one device, even when others start with it.
        for serial in "${!states[@]}"; do
            [[ $serial == "$target" ]] || continue
            is_whole=true matches=() waiting_matches=()
            if [[ ${states[$serial]} == device ]]; then matches=("$serial"); else waiting_matches=("$serial"); fi
        done
        if ! $is_whole && android_is_unattended; then
            echo "No connected device has the serial $target. An agent, or anyone without a terminal, has to pass one whole serial from this list with --target or ANDROID_SERIAL:" >&2
            android_describe "${ready[@]}" "${waiting[@]}" >&2
            return 1
        fi
        # One that waits for its owner's permission may be the one that was meant. One that is
        # offline may be an old connection to the same device.
        if ((${#matches[@]} > 0)); then
            for serial in "${waiting_matches[@]}"; do
                [[ ${states[$serial]} != unauthorized ]] || matches+=("$serial")
            done
        fi
        if ((${#matches[@]} > 1)); then
            echo "$target matches several devices; name one with --target or ANDROID_SERIAL:" >&2
            android_describe "${matches[@]}" >&2
            return 1
        elif ((${#matches[@]} == 0 && ${#waiting_matches[@]} > 0)); then
            echo "$target is not ready:" >&2
            android_describe "${waiting_matches[@]}" >&2
            return 1
        elif ((${#matches[@]} == 0)); then
            echo "No connected device matches $target. Connected:" >&2
            android_describe "${ready[@]}" "${waiting[@]}" >&2
            return 1
        fi
        target=${matches[0]}
    elif ((${#ready[@]} == 0)); then
        echo "No Android device is ready:" >&2
        android_describe "${waiting[@]}" >&2
        return 1
    elif android_is_unattended; then
        echo "Pass the whole serial of the device to install on with --target or ANDROID_SERIAL. None is picked for an agent or without a terminal:" >&2
        android_describe "${ready[@]}" "${waiting[@]}" >&2
        return 1
    else
        if ((${#waiting[@]} > 0)); then
            echo "Not ready:" >&2
            android_describe "${waiting[@]}" >&2
        fi
        if ((${#physical[@]} == 1)); then
            target=${physical[0]}
        else
            android_pick_device "${ready[@]}" || return
        fi
    fi
    echo "Using $target${models[$target]:+ (${models[$target]})}."
    export ANDROID_SERIAL=$target
}

# Prints what `cap run android --target` calls the chosen device. It lists most emulators by
# serial, but one with an older image only by the name of its virtual device.
android_cap_target() {
    local listed name
    # Its native-run ends a serial at the first space.
    if [[ $ANDROID_SERIAL == *' '* ]]; then
        echo "Live reload can't use $ANDROID_SERIAL, because its serial has a space in it. Use --static." >&2
        return 1
    fi
    if [[ $ANDROID_SERIAL != emulator-* ]]; then
        printf '%s\n' "$ANDROID_SERIAL"
        return 0
    fi
    if ! listed=$(pnpm --dir "$(dirname "${BASH_SOURCE[0]}")/../apps/web" exec cap run android --list --json); then
        printf '%s\n' "$listed" "Could not list the devices that live reload can use." >&2
        return 1
    fi
    if [[ $listed == *"\"id\":\"$ANDROID_SERIAL\""* ]]; then
        printf '%s\n' "$ANDROID_SERIAL"
        return 0
    fi
    name=$(adb emu avd name) || return
    name=${name%%$'\n'*}
    name=${name%$'\r'}
    if [[ -z $name || $name == KO:* ]]; then
        echo "Could not read the name of the virtual device on $ANDROID_SERIAL." >&2
        return 1
    fi
    if [[ $listed != *"\"id\":\"$name\""* ]]; then
        echo "Live reload finds $ANDROID_SERIAL neither by serial nor by its name, $name. Use --static." >&2
        return 1
    fi
    # Given a name, it takes the first emulator that has it.
    if (($(adb devices | grep -c '^emulator-') > 1)); then
        echo "Live reload knows $ANDROID_SERIAL only as $name, and another emulator may have that name. Stop the others, or use --static." >&2
        return 1
    fi
    printf '%s\n' "$name"
}

# Lets the app on the device reach this port of the host as its own localhost.
android_forward_port() {
    adb reverse "tcp:$1" "tcp:$1" >/dev/null || return
    echo "Forwarding port $1 through adb until the device disconnects."
}

# Prints where the device keeps the dev app's APK. Returns 1 when it has none, and 2 when it
# can't be asked.
android_installed_apk() {
    local answer
    # pm fails without a word when there is no app, and adb fails when there is no connection.
    answer=$(adb shell "pm path org.iloni.acme.dev; echo asked" 2>/dev/null) || return 2
    answer=${answer//$'\r'/}
    [[ $answer == *asked ]] || return 2
    [[ $answer == package:* ]] || return 1
    answer=${answer%%$'\n'*}
    printf '%s\n' "${answer#package:}"
}

# Whether the dev app on the device is exactly this APK. Returns 1 when there is no app, 2 when
# that can't be told, and 3 when it is another version.
android_has_apk() {
    local path built installed
    path=$(android_installed_apk) || return
    # Both macOS and Android have cksum. It prints a checksum and the size.
    built=$(cksum "$1" | awk '{ print $1, $2 }') || return 2
    installed=$(adb shell cksum "$path" 2>/dev/null | awk '{ print $1, $2 }') || return 2
    [[ -n $built && -n $installed ]] || return 2
    [[ $installed == "$built" ]] || return 3
}

# Runs `adb install … <apk>` and says on descriptor 3 how much of the app has reached the device,
# which adb itself does not. Only on Linux, and only for a device on the network whose adb server
# runs here; otherwise this just installs.
adb_install() {
    local said status=0
    if [[ ${ANDROID_SERIAL:-} != *:* || ! -d /proc/self/fd ]] || ! command -v ss >/dev/null ||
        ! said=$(mktemp 2>/dev/null); then
        adb install "$@" 3>&-
        return
    fi
    {
        # Descriptor 4 keeps it readable, and nothing is left behind when this is cancelled.
        rm -f "$said"
        (
            pid=$BASHPID
            show_sent "$pid" "${!#}" >&3 2>/dev/null &
            # In this shell's place, so that whatever stops the script stops adb too.
            exec adb install "$@" 2>&4 3>&- 4>&-
        ) || status=$?
        cat /proc/self/fd/4 >&2
    } 4<>"$said"
    return "$status"
}

# What the device has confirmed on its connections with adb's server so far, in bytes. Linux keeps
# a dead one that adb has closed for some minutes, and its bytes would be missing once it is gone.
arrived() {
    ss -tniH state established dst "$ANDROID_SERIAL" | grep -o 'bytes_acked:[0-9]*' |
        awk -F: '{ sum += $2 } END { print sum + 0 }'
}

# Says how much of the APK $2 has arrived until the process $1 ends. adb takes in several MB, or
# most of the app, before they leave, so how far it is in the file says little.
show_sent() {
    local pid=$1 size begun same percent megabytes shown=0 step=${INSTALL_STEP:-5}
    size=$(stat -Lc %s "$2")
    begun=$(arrived)
    ((begun > 0)) || return 0
    # A terminal shows one line that changes; a log gets one for every 5%, or every INSTALL_STEP.
    [[ ! -t 1 ]] || step=1
    while sleep 0.5; do
        # adb says this first when it sends only the changes.
        same=$(sed -n 's/^\([0-9]*\) bytes are equal out of .*/\1/p' /proc/self/fd/4)
        percent=$((($(arrived) - begun) * 100 / (size - ${same:-0} + 1)))
        megabytes=$(((size - ${same:-0} + 500000) / 1000000))
        [[ -d /proc/$pid/fd ]] || break
        ((megabytes > 0 && percent >= shown + step && percent <= 100)) || continue
        # Each line ends, as whatever is printed next must not land on it.
        [[ ! -t 1 ]] || ((shown == 0)) || printf '\e[A\e[K'
        shown=$((percent - percent % step))
        printf 'Sending the app: %d%% of %d MB\n' "$shown" "$megabytes"
    done
}

# Whether SIGINT ended the adb that left the status $1. If so, it ends this script too. Ctrl+C goes
# to both, but bash drops its own if that arrives a moment after adb has ended, and then the script
# would go on as if the install had failed.
interrupted() {
    (($1 == 128 + 2)) || return
    kill -INT "$$"
}

# Installs an APK over the app that is there, keeping its data. `cap run` sends the whole APK
# each time, and uninstalls an app it cannot replace, along with its unsynced changes.
android_install() {
    local apk=$1 fast=--fastdeploy help output status=0 found=0
    # Fast deploy sends only what differs from the APK on the device. platform-tools 37.0.3
    # takes it only under a new name, and says a later version will drop it.
    help=$(adb help 2>&1) || true
    [[ $help != *--deprecated-fastdeploy* ]] || fast=--deprecated-fastdeploy
    { output=$(adb_install -r -t "$fast" "$apk" 2>&1) || status=$?; } 3>&1
    ! interrupted "$status" || return "$status"
    printf '%s\n' "$output"
    # platform-tools 37.0.3 can succeed without a word although Android refused the app.
    if ((status == 0)) && android_has_apk "$apk"; then
        # platform-tools 37.0.1 does this on Android 16 and 17, whose version it fails to read.
        [[ $output != *"Fast Deploy is only compatible"* ]] ||
            echo "This version of adb sent the whole app. Update platform-tools to send only what changed."
        return 0
    fi
    # Android refuses the same app for these again, however it is sent: it has another signature, is
    # older than the one there, or needs a newer Android. Damaged changes cause none of them.
    if [[ $output =~ INSTALL_FAILED_(UPDATE_INCOMPATIBLE|VERSION_DOWNGRADE|OLDER_SDK) ]]; then
        ((status != 0)) || status=1
    else
        # Whether Android refused the app or the changes arrived damaged, this settles it.
        echo "Could not confirm the install that sends only the changes; sending the whole app." >&2
        status=0
        adb_install -r -t "$apk" 3>&1 || status=$?
        ! interrupted "$status" || return "$status"
        ((status != 0)) || return 0
    fi
    # The first install may have worked, if only the connection dropped before it was confirmed.
    android_has_apk "$apk" || found=$?
    case "$found" in
        0)
            echo "The new version is on the device after all." >&2
            return 0
            ;;
        1) echo "The app was NOT installed." >&2 ;;
        3) echo "The new version was NOT installed. The old version is still on the device, and its data is kept." >&2 ;;
        *) echo "Could not tell whether the new version was installed. Reconnect the device and run this again." >&2 ;;
    esac
    return "$status"
}

# Opens the dev app, the only one dev.sh installs.
android_launch() {
    local output status=0
    output=$(adb shell am start -n org.iloni.acme.dev/org.iloni.acme.MainActivity 2>&1) || status=$?
    # On some versions of Android, am reports an error and still succeeds.
    if ((status != 0)) || [[ $output == *Error* ]]; then
        printf '%s\n' "$output" >&2
        echo "Installed, but it did not open by itself." >&2
    fi
}

# --- This checkout's own emulator ------------------------------------------------------------
#
#   ./scripts/android-device.sh start   start it, or give the running one more time
#   ./scripts/android-device.sh stop    stop it and delete its virtual device
#
# It has a memory limit, and only one emulator runs on a host at a time, Fetch's included: see
# docs/turn-queue.md in iiloni/foundation before changing the locks. A process of its own holds the
# turn, since an agent runs each command in another shell. That process also ends an emulator that
# was forgotten.
#
# The name of the virtual device tells this checkout's emulator from any other.

# Seconds that one is safe from others who want a turn, and that it runs at most, both since the
# last `start`. Then those to wait for a turn, and for Android to start.
emulator_safe=1800 emulator_most=3600 emulator_wait=3600 emulator_boot=300
emulator_poll=1
emulator_image=system-images/android-36/google_apis/x86_64
emulator_proc=/proc emulator_kvm=/dev/kvm

# Prints "<pid> <port> <name>" for each emulator on this host, whoever started it.
list_emulators() {
    local dir name port i
    local -a argv
    for dir in "$emulator_proc"/[0-9]*; do
        { mapfile -d '' -t argv <"$dir/cmdline"; } 2>/dev/null || continue
        [[ ${argv[0]:-} == */emulator/*/qemu-system-* ]] || continue
        name=unknown port=0
        for ((i = 1; i < ${#argv[@]}; i++)); do
            case ${argv[i]} in
                -avd) name=${argv[i + 1]:-unknown} ;;
                -port) port=${argv[i + 1]:-0} ;;
                @*) name=${argv[i]#@} ;;
            esac
        done
        printf '%s %s %s\n' "${dir##*/}" "$port" "$name"
    done
}

# Sets emulator_pid and serial to those of this checkout's emulator, or fails if none runs.
find_emulator() {
    local pid port name
    while read -r pid port name; do
        [[ $name == "$avd" ]] || continue
        emulator_pid=$pid serial=emulator-$port
        return 0
    done < <(list_emulators)
    return 1
}

# Whether the process that keeps this checkout's emulator is there. It is before the emulator, and
# until all is cleaned up.
emulator_is_kept() {
    local pid note
    read -r pid note 2>/dev/null <"$turn_dir/fetch-emulator.lock" || return
    [[ $pid =~ ^[1-9][0-9]*$ && $note == "emulator in $repo_root since "* ]] || return
    is_keeper "$pid"
}

# Whether process $1 runs keep_emulator. Until it runs a program of its own, a new process still
# looks like the shell that started it. Then it is setsid, with the same arguments, and has none at
# all while Linux replaces that with bash, so only bash counts.
is_keeper() {
    tr '\0' ' ' 2>/dev/null <"/proc/$1/cmdline" | grep -q '^bash .*android-device.sh keep '
}

# Whether someone waits for the turn. The first in line holds the line until it has the turn, and
# older scripts of Fetch wait for the turn itself. Only looks, as trying a lock would take it.
emulator_is_wanted() {
    local line turn
    line=$(stat -c %i "$turn_dir/fetch-emulator-queue.lock" 2>/dev/null) || return
    turn=$(stat -c %i "$turn_dir/fetch-emulator.lock" 2>/dev/null) || return
    grep -qE -e "$turn_device:$line " -e "-> .*$turn_device:$turn " /proc/locks
}

# What the emulator holds itself, in MB, without the files that Linux keeps in memory for it and
# would drop first. $1 is its memory group.
emulator_memory_mb() {
    local key value bytes=0
    while read -r key value; do
        [[ $key != anon ]] || bytes=$value
    done 2>/dev/null <"$1/memory.stat"
    read -r value 2>/dev/null <"$1/memory.swap.current" || value=0
    echo $(((bytes + value) / 1024 ** 2))
}

# The group that run_with_memory_limit made for process $1. Fails if there is none.
emulator_group() {
    local group
    group=$(cut -d: -f3 "/proc/$1/cgroup" 2>/dev/null) || return
    [[ $group == *.scope/run && $group != "$(cut -d: -f3 /proc/self/cgroup)" ]] || return
    printf '/sys/fs/cgroup%s\n' "$group"
}

# Waits for a lock, but not once this shell is gone: a flock left behind would hold up everyone.
# The signal only comes if this shell ends after setpriv asked for it, so look for that once more.
wait_for_lock() {
    # shellcheck disable=SC2016 # Expanded by the inner shell.
    setpriv --pdeathsig TERM sh -c '[ "$PPID" = "$0" ] || exit 1; exec flock "$@"' "$BASHPID" "$@"
}

# Takes the line and then the turn, as Fetch's runs do. Fails once emulator_wait is over.
take_emulator_turn() {
    local lock left holder
    exec 7>>"$turn_dir/fetch-emulator-queue.lock" 9>>"$turn_dir/fetch-emulator.lock"
    for lock in 7 9; do
        ! flock -n "$lock" || continue
        # The process that signed it comes first.
        holder=$(<"$turn_dir/fetch-emulator.lock")
        holder=${holder#* }
        if ! $emulator_told; then
            echo "Waiting for a turn, as only one emulator may run at a time. Now: ${holder:-unknown}."
            emulator_told=true
        fi
        left=$((emulator_begun + emulator_wait - SECONDS))
        ! wait_for_lock -w "$((left > 0 ? left : 0))" "$lock" 8>&- || continue
        echo "Gave up after waiting $((emulator_wait / 60)) minutes for a turn with the emulator. Try again later." >&2
        return 1
    done
}

# Waits for the turn with the one emulator a host may run, and for memory. Returns holding the turn.
# It holds neither that nor the line while it waits for memory or for an emulator without a turn to
# go away, so that Fetch's runs, which can end one that they kept, are never behind it then. A
# sleep outlives a `start` that is killed, so none may keep the checkout's lock.
wait_for_emulator() {
    local others said='' emulator_begun=$SECONDS emulator_told=false
    local memory_free memory_needed memory_starting memory_waited=0 memory_told=0
    while :; do
        take_emulator_turn || return
        others=$(list_emulators | awk '{ print (NR > 1 ? ", " : "") $3 " (process " $1 ")" }' ORS='')
        if [[ -z $others ]] && has_run_memory 'an emulator'; then
            exec 7>&-
            return 0
        fi
        exec 7>&- 9>&-
        if [[ -z $others ]]; then
            memory_told=$memory_waited
            wait_for_memory 'an emulator' 8>&- || return
            continue
        fi
        if ((SECONDS - emulator_begun >= emulator_wait)); then
            echo "Gave up after waiting $((emulator_wait / 60)) minutes for another emulator to stop: $others. Whoever started it has to stop it." >&2
            return 1
        fi
        if [[ $others != "$said" ]]; then
            echo "Waiting for another emulator to stop, as only one may run at a time: $others."
            said=$others
        fi
        sleep "$emulator_poll" 8>&-
    done
}

# Prints a port that no emulator has. adb looks for them on these.
free_emulator_port() {
    local port hex listed
    if ! listed=$(timeout 60 adb devices); then
        echo "adb could not list the devices." >&2
        return 1
    fi
    for ((port = 5554; port < 5586; port += 2)); do
        [[ $listed != *"emulator-$port"* ]] || continue
        printf -v hex '(%04X|%04X)' "$port" "$((port + 1))"
        ! grep -qsE "^ *[0-9]+: [0-9A-F]+:$hex [0-9A-F:]+ 0A " /proc/net/tcp /proc/net/tcp6 || continue
        echo "$port"
        return 0
    done
    echo "Every port for an emulator is taken." >&2
    return 1
}

create_emulator() {
    rm -rf "${home:?}"
    mkdir -p "$home/avd/$avd.avd" "$home/tmp" || return
    printf 'path=%s\ntarget=android-36\n' "$home/avd/$avd.avd" >"$home/avd/$avd.ini"
    # A phone.
    printf '%s\n' abi.type=x86_64 disk.dataPartition.size=4G fastboot.forceColdBoot=yes \
        hw.camera.back=none hw.camera.front=none hw.cpu.arch=x86_64 hw.cpu.ncore=4 \
        hw.gpu.enabled=yes hw.keyboard=yes hw.lcd.density=420 hw.lcd.height=2400 \
        hw.lcd.width=1080 hw.ramSize=3072 "image.sysdir.1=$emulator_image/" tag.id=google_apis \
        >"$home/avd/$avd.avd/config.ini"
}

# Runs the emulator on port $1, holds the turn until it has ended, and says in $home/ended why it
# did. Runs detached, with the turn as descriptor 9. $2 is the process of the `start` that wants it.
keep_emulator() {
    local port=$1 starter=$2 parent signer
    local job pid='' group='' now since seen used most=0 why='' log='' asked=0 sent process
    local -a left
    # The next command knows this process by the turn's note. If `start` is killed before it wrote
    # that, nobody could find this one, so it gives up the turn before there is an emulator.
    while :; do
        read -r _ _ _ parent _ <"/proc/$$/stat"
        # After the look at the parent, which can write it until it ends.
        read -r signer _ 2>/dev/null <"$turn_dir/fetch-emulator.lock" || signer=''
        [[ $signer != "$$" ]] || break
        [[ $parent == "$starter" ]] || return 0
        sleep 0.05
    done
    printf -v since '%(%s)T' -1
    # When the agent that started it ends, so does everything it started.
    trap 'why=${why:-"as the agent or terminal that started it ended"}' TERM INT HUP
    # The CPU draws its graphics: the GPU is no use to an emulator without a window.
    # shellcheck disable=SC2016 # Expanded by the inner shell.
    ANDROID_HOME=$sdk ANDROID_SDK_ROOT=$sdk ANDROID_AVD_HOME=$home/avd TMPDIR=$home/tmp \
        run_with_memory_limit "$emulator_memory" bash -c '
            echo "$BASHPID" >"$0/pid"
            exec "$@" >"$0/log" 2>&1
        ' "$home" "$sdk/emulator/emulator" -avd "$avd" -port "$port" -gpu swangle \
        -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics >"$home/messages" 2>&1 9>&- &
    job=$!
    while kill -0 "$job" 2>/dev/null; do
        [[ -n $pid ]] || { read -r pid <"$home/pid"; } 2>/dev/null || pid=''
        # Without the file, as when someone cleared the cache at once, it could never be ended.
        [[ -n $pid ]] || ! find_emulator || pid=$emulator_pid
        [[ -z $pid || -n $group ]] || group=$(emulator_group "$pid") || group=''
        if [[ -n $group ]]; then
            used=$(emulator_memory_mb "$group")
            ((used <= most)) || most=$used
        fi
        printf -v now '%(%s)T' -1
        # Without the file, as when someone cleared the cache, the last time known counts.
        ! seen=$(stat -c %Y "$home/since" 2>/dev/null) || since=$seen
        if [[ -n $why ]]; then
            :
        elif [[ -e $home/stopped ]]; then
            why='as it was told to stop'
        elif [[ ! -e $repo_root/.git ]]; then
            why='as its checkout is gone'
        elif ((now - since >= emulator_most)); then
            why="as nobody asked for more time in $((emulator_most / 60)) minutes"
        elif ((now - since >= emulator_safe)) && emulator_is_wanted; then
            why="as another checkout was waiting for a turn and it had had its $((emulator_safe / 60)) minutes"
        fi
        if [[ -n $why && -n $pid ]]; then
            if ((asked == 0)); then
                asked=$now
                # For a `start` at this moment.
                touch "$home/ending" 2>/dev/null || true
                kill "$pid" 2>/dev/null || true
            elif ((now - asked >= 20)); then
                kill -KILL "$pid" 2>/dev/null || true
            fi
        fi
        sleep "$emulator_poll" || true
    done
    # What it started can outlive it. An adb server is everyone's, so that stays.
    for sent in TERM KILL; do
        mapfile -t left 2>/dev/null <"${group:-/nonexistent}/cgroup.procs" || left=()
        for process in "${left[@]}"; do
            [[ $(cat "/proc/$process/comm" 2>/dev/null) == adb ]] || kill -s "$sent" "$process" 2>/dev/null || true
        done
        [[ -z $group || ! -e $group ]] || sleep 1
    done
    if [[ ! -e $repo_root/.git ]]; then
        rm -rf "${home:?}"
        return 0
    fi
    if [[ -e $home/stopped ]]; then
        why='as it was told to stop'
    elif grep -q 'reached its limit' "$home/messages" 2>/dev/null; then
        why="as it reached its memory limit of $emulator_memory. An emulator grows as it is used, so start a new one"
    elif [[ -z $why ]]; then
        why='by itself. This is the end of its log'
        log=$(tail -qn 15 "$home/messages" "$home/log" 2>/dev/null) || true
    fi
    mkdir -p "$home"
    {
        ((most == 0)) || printf 'The emulator used up to %s MB of memory.\n' "$most"
        printf 'It ended at %(%H:%M)T %s.\n%s' -1 "$why" "${log:+$log$'\n'}"
    } >"$home/ended"
    rm -rf "${home:?}/tmp" "${home:?}/avd"
}

# Says once how the last one ended. Fails if there is nothing to say.
explain_emulator_end() {
    [[ -e $home/ended ]] || return
    cat "$home/ended"
    rm -f "${home:?}/ended"
}

# Waits until Android runs on this checkout's emulator. Asks for its name before anything else, as
# only that says whose it is. An adb server that this starts must not keep the checkout's lock.
wait_for_android() {
    local begun=$SECONDS name
    until find_emulator &&
        name=$(timeout 10 adb -s "$serial" emu avd name 2>/dev/null 8>&-) && [[ ${name%%[$'\r\n']*} == "$avd" ]] &&
        [[ $(timeout 10 adb -s "$serial" shell getprop sys.boot_completed 2>/dev/null 8>&-) == 1* ]]; do
        if ! find_emulator && ! emulator_is_kept; then
            explain_emulator_end >&2 || echo "The emulator was stopped." >&2
            return 1
        fi
        if ((SECONDS - begun >= emulator_boot)); then
            echo "Android did not start within $((emulator_boot / 60)) minutes." >&2
            stop_emulator >&2
            return 1
        fi
        sleep 1 8>&-
    done
}

start_emulator() {
    local port needed group since
    if ! command -v adb >/dev/null; then
        echo "adb not found; install Android platform-tools." >&2
        return 1
    fi
    for needed in "$sdk/emulator/emulator" "$sdk/$emulator_image"; do
        [[ ! -e $needed ]] || continue
        echo "$needed is missing. Install it with: sdkmanager emulator '${emulator_image//\//;}'" >&2
        return 1
    done
    if ! flock -n 8; then
        echo "Waiting for another start in $repo_root."
        wait_for_lock 8
    fi
    if [[ -e $home/ending ]] && emulator_is_kept; then
        echo "The emulator of this checkout is just ending."
        while emulator_is_kept; do sleep 0.2 8>&-; done
    fi
    if find_emulator || emulator_is_kept; then
        echo "The emulator of this checkout is already running."
        if emulator_is_wanted; then
            echo "Another checkout is waiting for a turn, so it gets no more time."
        else
            mkdir -p "$home"
            touch "$home/since"
        fi
    else
        explain_emulator_end || true
        wait_for_emulator || return
        # With the turn and no emulator running, these are left from ones that were killed.
        rm -rf "${cache:?}"/*/avd "${cache:?}"/*/tmp
        # Its server would otherwise keep these locks.
        if ! timeout 60 adb start-server 8>&- 9>&-; then
            echo "adb could not start its server." >&2
            return 1
        fi
        port=$(free_emulator_port 8>&- 9>&-) || return
        create_emulator || return
        touch "$home/since"
        setsid bash "$repo_root/scripts/android-device.sh" keep "$port" "$$" </dev/null >/dev/null 2>&1 8>&- &
        # It starts nothing until the note names it, and ends if this is killed before that. So sign
        # only once emulator_is_kept knows it: from then on, the next command takes it up.
        until is_keeper "$!" || ! kill -0 "$!" 2>/dev/null; do sleep 0.05 8>&- 9>&-; done
        # Whoever waits reads this too.
        printf '%s emulator in %s since %(%H:%M)T\n' "$!" "$repo_root" -1 >"$turn_dir/fetch-emulator.lock"
        exec 9>&-
        echo "Starting an emulator on port $port, with at most $emulator_memory of memory."
    fi
    wait_for_android || return
    # Such as that it has no memory limit.
    cat "$home/messages" >&2 2>/dev/null || true
    if group=$(emulator_group "$emulator_pid"); then
        echo "It uses $(emulator_memory_mb "$group") MB of its limit of $emulator_memory, and grows as it is used."
    fi
    since=$(stat -c %Y "$home/since") || return
    printf 'It is yours until %(%H:%M)T. After that it ends once another checkout wants one, and at %(%H:%M)T at the latest.\n' \
        "$((since + emulator_safe))" "$((since + emulator_most))"
    echo "Run this again for more time, and ./scripts/android-device.sh stop when you are done."
    echo "Ready: ./scripts/dev.sh android --static --target $serial"
}

stop_emulator() {
    local try
    if find_emulator || emulator_is_kept; then
        mkdir -p "$home"
        touch "$home/stopped"
        # The process that keeps it does this within a second, unless it was killed itself.
        ! find_emulator || kill "$emulator_pid" 2>/dev/null || true
        for ((try = 0; try < 150; try++)); do
            find_emulator || emulator_is_kept || break
            ((try != 100)) || ! find_emulator || kill -KILL "$emulator_pid" 2>/dev/null || true
            sleep 0.2
        done
        if find_emulator; then
            echo "Could not stop $serial (process $emulator_pid)." >&2
            return 1
        fi
        echo "Stopped the emulator of this checkout."
        explain_emulator_end || true
    # What a killed one was just running can hold this for a moment.
    elif ! wait_for_lock -w 2 8; then
        echo "This checkout is still starting an emulator. End that command first." >&2
        return 1
    else
        echo "No emulator of this checkout is running."
        explain_emulator_end || true
    fi
    rm -rf "${home:?}"
}

emulator_main() {
    local repo_root checkout avd cache home sdk turn_dir turn_device emulator_pid serial
    case "$#:${1:-}" in
        1:start | 1:stop)
            if [[ ! -r /proc/locks || ! -w $emulator_kvm ]] || ! command -v flock setpriv >/dev/null; then
                echo "This needs Linux with KVM and util-linux. Elsewhere, use Android Studio's emulator." >&2
                return 1
            fi
            ;;
        3:keep) ;;
        *)
            echo "Usage: ./scripts/android-device.sh start | stop" >&2
            return 2
            ;;
    esac
    repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
    avd=acme-$(printf %s "$repo_root" | sha256sum | cut -c 1-10)
    # On disk, as /tmp can be in memory.
    cache=${XDG_CACHE_HOME:-$HOME/.cache}/acme-emulator
    home=$cache/$avd
    sdk=${ANDROID_HOME:-$HOME/Android/Sdk}
    find_turns || return
    if [[ $1 == keep ]]; then
        keep_emulator "$2" "$3"
        return
    fi
    checkout=$(git -C "$repo_root" rev-parse --absolute-git-dir) || return
    exec 8>>"$checkout/acme-emulator.lock"
    "${1}_emulator"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
    set -euo pipefail
    # shellcheck source=scripts/turn-queue.sh
    source "$(dirname "$0")/turn-queue.sh"
    # shellcheck source=scripts/memory-limit.sh
    source "$(dirname "$0")/memory-limit.sh"
    # On one line, as the file may change while this runs.
    emulator_main "$@"; exit
fi
