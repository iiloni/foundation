#!/usr/bin/env bash
# The required check must fail closed when its dependencies are skipped or cancelled.
#
# BEFORE_APPROVAL=true opts in to reporting on a PR that waits for approval: it passes when
# the jobs that ran passed, and E2E nobody requested yet is not a failure. That result says
# nothing about merging, so only a job that is not named after the required check may set it.
# Without it, a PR that is not approved always fails.
#
# BUILD_ANDROID=false says that a PR changes nothing the Android build uses (change-scope.ts). Only
# then may that build be skipped.
set -euo pipefail

report() {
    echo "$1"
    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
        printf '%s\n' "$1" >> "$GITHUB_STEP_SUMMARY"
    fi
}

fail() {
    report "$1"
    exit 1
}

[[ "${REUSE_RESULT:-}" == success ]] || fail 'CI setup failed or was cancelled. Rerun CI.'

before_approval=false
if [[ "${BEFORE_APPROVAL:-}" == true ]]; then
    [[ "${EVENT_NAME:-}" == pull_request && "${MERGE_APPROVED:-}" == false ]] ||
        fail 'Only a PR without merge approval can report its checks before approval.'
    before_approval=true
fi

case "${EVENT_NAME:-}/${SCOPE:-}" in
    pull_request/full|push/full|merge_group/full|workflow_dispatch/full|workflow_call/full|schedule/full) ;;
    # An app that runs its full suite on a schedule only checks a merge it can't reuse a PR for.
    push/merged) ;;
    pull_request/docs|push/docs|pull_request/native|pull_request/web|pull_request/server|pull_request/specs) ;;
    *) fail 'Unknown or incomplete CI scope for this event.' ;;
esac
if [[ "${FORCE_FULL:-}" == true && "$SCOPE" != full ]]; then
    fail 'The run e2e label requires full CI.'
fi
if [[ "$SCOPE" == docs || "$SCOPE" == native || "$SCOPE" == merged ]]; then
    [[ "${E2E_REQUESTED:-}" == false ]] || fail 'Inconsistent E2E plan.'
elif [[ "$before_approval" == true && "${E2E_REQUESTED:-}" == false && "${FORCE_FULL:-}" != true ]]; then
    : # It runs once the PR is approved.
elif [[ "${E2E_REQUESTED:-}" != true ]]; then
    fail 'E2E has not been requested. Apply "run e2e" for testing, or "merge on pass" once approved.'
fi

if [[ "${RUN_CHECKS:-}" == false ]]; then
    case "${EVENT_NAME:-}" in
        push|workflow_dispatch|schedule)
            if [[ -n "${PR_CI_SOURCE:-}" ]]; then
                [[ "$EVENT_NAME" == push && "$PR_CI_SOURCE" =~ ^[1-9][0-9]*$ ]] ||
                    fail 'Only a main push can reuse a verified PR tree.'
                report "The same tree passed PR validation in run $PR_CI_SOURCE."
            else
                report 'Full CI for this exact commit already passed.'
            fi
            exit 0
            ;;
        pull_request)
            [[ "${EVENT_ACTION:-}" == labeled ]] ||
                fail 'Only a PR label change may reuse full CI.'
            [[ "${E2E_REQUESTED:-}" == true && "${PR_CI_SOURCE:-}" =~ ^[1-9][0-9]*$ ]] ||
                fail 'PR validation requires a full CI pass for the tested merge commit.'
            passed="Full CI already passed for this merge commit in run $PR_CI_SOURCE"
            ;;
        *) fail 'This event must run checks and E2E for the tested commit.' ;;
    esac
else
    [[ "${RUN_CHECKS:-}" == true ]] || fail 'CI setup did not produce a valid test plan.'
    [[ "${CHECK_RESULT:-}" == success ]] || fail 'The selected checks must pass.'
    if [[ "$SCOPE" == full || "$SCOPE" == web || "$SCOPE" == native ]]; then
        if [[ "${BUILD_ANDROID:-}" == false && "${NATIVE_RESULT:-}" == skipped ]]; then
            [[ "$EVENT_NAME" == pull_request && "$SCOPE" != native && "${FORCE_FULL:-}" != true ]] ||
                fail 'Only a PR that changes nothing the Android build uses can go without it.'
            report 'No Android build: this PR changes nothing that it uses.'
        else
            [[ "${NATIVE_RESULT:-}" == success ]] || fail 'Native Android builds must pass; skipped or cancelled builds do not count.'
        fi
    fi
    if [[ "$SCOPE" == docs ]]; then
        # Also the scope of a change that only `check` tests, such as a unit test (change-scope.ts).
        passed='Checks passed. Nothing else tests this kind of change; likewise, E2E is not required for a documentation-only change'
    elif [[ "$SCOPE" == merged ]]; then
        passed='Checks passed (not a full pass: the rest waits for the scheduled run on main)'
    elif [[ "$SCOPE" == native ]]; then
        passed='Native Android checks passed'
    elif [[ "$E2E_REQUESTED" == false ]]; then
        passed='Checks passed; E2E runs once the PR is approved'
    elif [[ "$SCOPE" == specs ]]; then
        [[ "${SELECTED_RESULT:-}" == success ]] || fail 'Changed E2E specs must pass.'
        passed='Checks and changed E2E specs passed'
    else
        [[ "${DESKTOP_RESULT:-}" == success ]] || fail 'Desktop E2E must pass; skipped or cancelled tests do not count.'
        [[ "${ANDROID_RESULT:-}" == success ]] || fail 'Android E2E must pass; skipped or cancelled tests do not count.'
        passed='Checks and both E2E projects passed'
    fi
fi

if [[ "$before_approval" == true ]]; then
    report "$passed. Merging still needs the \"merge on pass\" label."
    exit 0
fi

if [[ "${EVENT_NAME:-}" == pull_request && "${MERGE_APPROVED:-}" != true ]]; then
    fail "$passed, but merge approval is still required. Apply the \"merge on pass\" label once functionality and design are approved for merging after tests pass."
fi

if [[ "$EVENT_NAME" == pull_request && "${PR_APPROVED_NOW:-}" != true ]]; then
    fail 'This PR no longer has current merge approval for its tested head.'
fi

report "$passed for the tested commit."
