# Foundation — agent guide

Read [README.md](README.md) first: it says how sharing works, how to change a shared file and what
belongs here.

**If you orchestrate this project** instead of working on one task: at the start and after every
compaction, when the conversation begins with a summary, read `PLAYBOOK.md`, `throw-mcp.md` and your
project's file in the `orchestrator` repository beside this checkout before you do anything else.

## Rules

- `files/` is code for an app called Acme. Never write a real app's name there, and use `acme`,
  `Acme`, `ACME`, `org.iloni.acme` and `acme records` only where an app's own should appear.
- Keep shared files free of per-app branches. If the apps need different behavior, the file is not
  shared, or the app passes the difference in.
- A change here reaches every app that takes the file, and those sync PRs merge without another
  approval. Say in the PR which apps take the changed files (`git grep` their `foundation.json`), what
  changes for each, and whether anyone will see it. Changes to the interface or to Android need the
  owner's explicit approval for every app listed.
- A shared file may import from an app's own files only what every app that takes it has. Give such
  an import a stub under `stubs/` so it typechecks here.
- `files/scripts/foundation.ts` must run with no dependencies installed.
- Keep a shared file's tests beside it under `files/` when they need nothing from the app. Tests that
  read an app's workflows or other scripts stay in the app.

## Working here

- `pnpm check` runs lint, types and tests, and must pass before you finish. No Docker is needed.
- Files under `files/apps/web/src` are typechecked by `tsconfig.web.json` and tested with vitest and
  jsdom, as in the apps. Those under `files/apps/server/src` use `tsconfig.server.json` and vitest
  without a DOM. Their tests that need Postgres skip themselves wherever `ACME_TEST_POSTGRES` is
  unset, as it is here, so run those in an app whose server tests set it. The Java under `files/apps/web/android` is not compiled here: run the
  Android unit tests in an app that takes it. The CSS is linted but not built here: compare the built
  CSS of each app that takes it, before and after.
- `pnpm test:e2e` tests `files/e2e/fixtures.ts` in Chromium, on desktop and Android. `pnpm check` leaves
  it out, but CI always runs it: run it when you change the fixture or its tests. They are in
  `tests/e2e/`, not beside the fixture, so that no app runs them too, and open the small static page in
  `tests/e2e/app/`. Install the browser with `pnpm exec playwright install --only-shell chromium`.
- Work on a branch in a worktree and open a draft PR. Merge only once the owner approves. The one
  exception is a fix for a test flake that meets the conditions in the orchestrators' playbook
  ("Shared Code"): it never touches the scripts that decide what a PR must pass, weakens a test or
  changes how an app behaves.
- `node` on the development server is older than `.nvmrc`; the tools must run on both.
- End commit messages with the `Co-Authored-By` trailer: the apps' rulesets require it on sync commits.
