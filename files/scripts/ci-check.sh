#!/usr/bin/env bash
# Keep repository-wide static checks, brand checks and script tests on every PR.
# The normal local and release command still covers every package.
set -euo pipefail

# `pnpm check` compares shared files with foundation.json. Only here is that file itself compared
# with foundation, which takes a network connection.
node scripts/foundation.ts check --remote

case "$1" in
    full|docs|merged) exec pnpm check ;;
    web|server|specs|native) ;;
    *) exit 1 ;;
esac
pnpm brand:check
pnpm lint
pnpm typecheck
node --test scripts/*.test.ts
if [[ "$1" == web || "$1" == server ]]; then
    pnpm --filter "@acme/$1" test
    pnpm --filter "@acme/$1" build
fi
