# shellcheck shell=bash
# Picks the Android device `./scripts/dev.sh android` installs on, and installs the bundled
# app there, sending only what changed. Sourced by dev.sh, which keeps the app's ports,
# channel and build steps.
#
# Agents run this too, on a host where someone's own phone is often connected. So a device is
# only ever picked for a person at a terminal: anyone else names one, and so does an agent that
# has a terminal. And an emulator is never picked for anybody, because it usually belongs to an
# agent that is using it.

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

# Exports ANDROID_SERIAL, which adb reads, as the device that $1 (--target) or else
# ANDROID_SERIAL names: a serial, or else the only device with a serial that starts with it or
# a model or device name that contains it. With neither set, a person at a terminal gets the
# only physical device or is asked, and anyone else, or an agent, gets the list and an error.
android_select_device() {
    local target=${1:-${ANDROID_SERIAL:-}} wanted wanted_name listing serial state model name product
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
            matches=() waiting_matches=()
            if [[ ${states[$serial]} == device ]]; then matches=("$serial"); else waiting_matches=("$serial"); fi
        done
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
    elif [[ ! -t 0 || ! -t 2 || -n ${AI_AGENT:-}${CLAUDECODE:-}${CODEX_THREAD_ID:-}${ANTIGRAVITY_AGENT:-} ]]; then
        echo "Name the device to install on with --target or ANDROID_SERIAL. None is picked for an agent or without a terminal:" >&2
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

# Installs an APK over the app that is there, keeping its data. `cap run` sends the whole APK
# each time, and uninstalls an app it cannot replace, along with its unsynced changes.
android_install() {
    local apk=$1 fast=--fastdeploy help output status=0 found=0
    # Fast deploy sends only what differs from the APK on the device. platform-tools 37.0.3
    # takes it only under a new name, and says a later version will drop it.
    help=$(adb help 2>&1) || true
    [[ $help != *--deprecated-fastdeploy* ]] || fast=--deprecated-fastdeploy
    output=$(adb install -r -t "$fast" "$apk" 2>&1) || status=$?
    printf '%s\n' "$output"
    # platform-tools 37.0.3 can succeed without a word although Android refused the app.
    if ((status == 0)) && android_has_apk "$apk"; then
        # platform-tools 37.0.1 does this on Android 16 and 17, whose version it fails to read.
        [[ $output != *"Fast Deploy is only compatible"* ]] ||
            echo "This version of adb sent the whole app. Update platform-tools to send only what changed."
        return 0
    fi
    # Whether Android refused the app or the changes arrived damaged, this settles it.
    echo "Could not confirm the install that sends only the changes; sending the whole app." >&2
    status=0
    adb install -r -t "$apk" || status=$?
    ((status != 0)) || return 0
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
