# shellcheck shell=bash
# Picks the Android device `./scripts/dev.sh android` installs on, and installs the bundled
# app there, sending only what changed. Sourced by dev.sh, which keeps the app's ports,
# channel and build steps.
#
# Agents run this too, on a host where someone's own phone is often connected. So a device is
# only ever picked for a person at a terminal: anyone else names one. And an emulator is never
# picked for anybody, because it usually belongs to an agent that is using it.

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
# only physical device or is asked, and anyone else gets the list and an error.
android_select_device() {
    local target=${1:-${ANDROID_SERIAL:-}} wanted listing serial state model name
    local -a physical=() emulators=() waiting=() matches=() waiting_matches=()
    local -A models=() states=()
    if ! command -v adb >/dev/null; then
        echo "adb not found; install Android platform-tools." >&2
        return 1
    fi
    listing=$(adb devices -l) || return 1
    wanted=${target,,}
    while IFS='|' read -r serial state model name; do
        models[$serial]=$model
        states[$serial]=$state
        if [[ $state != device ]]; then
            waiting+=("$serial")
        # An emulator reached over the network has an address for a serial.
        elif [[ $serial == emulator-* || ${model,,} == *sdk_gphone* || ${model,,} == *android_sdk* ]]; then
            emulators+=("$serial")
        else
            physical+=("$serial")
        fi
        if [[ ${serial,,} == "$wanted"* || ${model,,} == *"$wanted"* || ${name,,} == *"$wanted"* ]]; then
            if [[ $state == device ]]; then matches+=("$serial"); else waiting_matches+=("$serial"); fi
        fi
    done < <(awk '/^List of devices/ { listed = 1; next }
        listed && NF > 1 {
            state = $2 == "no" ? "no permissions" : $2
            model = name = ""
            for (i = 3; i <= NF; i++) {
                if ($i ~ /^model:/) model = substr($i, 7)
                if ($i ~ /^device:/) name = substr($i, 8)
            }
            print $1 "|" state "|" model "|" name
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
    elif [[ ! -t 0 || ! -t 2 ]]; then
        echo "Name the device to install on with --target or ANDROID_SERIAL. Without a terminal none is picked:" >&2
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

# Prints what `cap run android --target` calls the chosen device. It knows a running emulator
# only by the name of its virtual device, not by its serial.
android_cap_target() {
    local name
    if [[ $ANDROID_SERIAL != emulator-* ]]; then
        printf '%s\n' "$ANDROID_SERIAL"
        return 0
    fi
    name=$(adb emu avd name) || return
    name=${name%%$'\n'*}
    name=${name%$'\r'}
    if [[ -z $name ]]; then
        echo "Could not read the name of the virtual device on $ANDROID_SERIAL." >&2
        return 1
    fi
    printf '%s\n' "$name"
}

# Lets the app on the device reach this port of the host as its own localhost.
android_forward_port() {
    adb reverse "tcp:$1" "tcp:$1" >/dev/null || return
    echo "Forwarding port $1 through adb until the device disconnects."
}

# Installs an APK over the app that is there, keeping its data. `cap run` sends the whole APK
# each time, and uninstalls an app it cannot replace, along with its unsynced changes.
android_install() {
    local apk=$1 fast=--fastdeploy help output status=0
    # Fast deploy sends only what differs from the APK on the device. platform-tools 37.0.3
    # takes it only under a new name, and says a later version will drop it.
    help=$(adb help 2>&1) || true
    [[ $help != *--deprecated-fastdeploy* ]] || fast=--deprecated-fastdeploy
    output=$(adb install -r -t "$fast" "$apk" 2>&1) || status=$?
    printf '%s\n' "$output"
    if ((status == 0)); then
        # platform-tools 37.0.1 does this on Android 16 and 17, whose version it fails to read.
        [[ $output != *"Fast Deploy is only compatible"* ]] ||
            echo "This version of adb sent the whole app. Update platform-tools to send only what changed."
        return 0
    fi
    # The package manager refused the APK itself (another signing key, no space, ...), so
    # sending all of it would end the same way.
    if [[ $output == *INSTALL_FAILED_* || $output == *INSTALL_PARSE_FAILED_* ]]; then
        echo "The device refused the app. What was installed before is still there." >&2
        return "$status"
    fi
    echo "Could not send only the changes; sending the whole app." >&2
    adb install -r -t "$apk"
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
