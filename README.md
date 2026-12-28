# Foundation

The files that [Catch](https://github.com/iiloni/catch), [Throw](https://github.com/iiloni/throw),
[Bounce](https://github.com/iiloni/bounce) and [Dial](https://github.com/iiloni/dial) share, so a fix
made in one app reaches the others. [Audio](https://github.com/iiloni/audio), a native Android app,
can take some of the scripts too.

There is no package to install. Each app commits its own copies at their usual paths, with a
`foundation.json` that names the commit they came from and a hash of each. CI fails when a copy was
edited without going through here.

## How it works

- `files/` holds the shared files, laid out as they are in an app. They are real code for an app
  called Acme, so they lint, typecheck and run here as they are. Java is the exception: there is no
  Android project here, so each app's own build compiles and tests it. Syncing puts in each app's
  name, environment prefix, Java package and word for its records.
- `files/scripts/foundation.ts` is the tool, and is itself one of the shared files. An app without
  Node, such as Audio, leaves it out: it checks the hashes in its own way, `tools/rollout.ts` syncs it
  with the tool from `main` here, and edits to its shared files are made here. To take its first file,
  copy the tool into the app's `scripts/`, write a `foundation.json` without files, run
  `sync --add <path>` and delete the tool again.
- An app takes only the files listed in its `foundation.json`, and stays on its commit until it
  syncs.

Run these from an app's checkout:

```bash
node scripts/foundation.ts check              # were any copies edited here? (--remote also checks the lock)
node scripts/foundation.ts sync               # take the files as of foundation's main branch
node scripts/foundation.ts sync --add <path>  # start taking another file
node scripts/foundation.ts propose <checkout> # carry edits made here into a foundation checkout
```

## Changing a shared file

1. Edit the copy in the app where you need the change, and test it there.
2. In a foundation worktree on a new branch, run `propose` from the app with that worktree's path.
   It merges the edit into `files/`, stops at conflicts, and points out lines that need Acme's name.
3. Run `pnpm check`, open a PR here that says which apps the change affects, and merge it once
   approved.
4. Run `sync` in the app. Its own PR can now pass. If review changed your edit, `sync` stops rather
   than drop your version: compare the two, then pass `--force`.
5. `tools/rollout.ts` opens the sync PRs in the other apps that already take the file. A file that is
   new here reaches an app only through a PR there that adds it with `sync --add`, which needs the
   owner's approval.

An urgent fix can ship first: list the file under `forks` in the app's `foundation.json` with the
reason, then propose it and remove the fork afterwards. An app that needs a lasting difference keeps
its fork.

## What belongs here

A file belongs here when it should be the same in every app that takes it, and either changes often
enough that porting by hand gets missed or is needed by a new app. Everything else stays in the apps:

- Shells, navigation, routes, cards and anything else that makes a product look like itself.
- Schemas, migrations, authentication, authorization, protocol versions and restore logic.
- Signing, release and other workflow files. A changed file in `.github/workflows` can block
  promoting an earlier preview, so share the scripts that workflows call instead.

A file that needs a flag per app is a sign that it should not be shared.

## Tools

They run on the development server, where the apps' checkouts sit beside this one.

- `node tools/rollout.ts [--app <slug>] [--dry-run]` opens or refreshes one sync PR per app that is
  behind. It refuses to open one that changes anything but shared files. In apps with
  `"mergeSyncs": true` in `apps.json`, these PRs have a standing approval to merge when the app's CI
  passes. In any other app, now only Audio, the PR waits for the owner's `merge on pass`, and every
  run that finds the app behind pushes a new commit and first takes back an approval of the last one.
  Changing that field needs the owner's approval.

  With the standing approval, a new PR gets its labels one at a time, each after the CI run of the
  step before is listed, because GitHub counts `validation` only from the newest run and a skipped
  one could otherwise take its place. That should take under a minute per app. If the newest run still doesn't count, or no run appears, the tool says so and exits with an
  error. Running it again is safe and finishes a PR that is missing labels.
- `node tools/port-check.ts [--since <date>] [--save]` lists fixes merged in one app whose file also
  exists in a sibling, for the code that is not shared.
- `node tools/watch-full-runs.ts --config <file> [--status]` looks after the scheduled full runs on
  `main`, for the apps with `"fullRuns": true` in `apps.json` whose `ci.yml` has a `schedule`. A
  timer runs it every 15 minutes.

### Scheduled full runs

With a `schedule` in its `ci.yml`, an app runs its full suite on that schedule instead of after every
merge. That key is the switch that the shared scripts read, for CI and for releases, but the app's
workflows have to change in the same PR:

- `ci.yml` starts no browser tests for the scope `merged`, runs `wait-for-ci.ts check` for `schedule`
  too, saves Playwright's JSON reports, and has a `repeat failures` job that runs
  `repeat-failures.ts`.
- `release.yml` waits longer, with `CI_WAIT_MINUTES` and its job's own limit, since a release may
  need a full run first.

Throw's `ci.yml` is the example, and an app's `docs/ci.md` says what runs when.

The same key gives a PR that changes nothing the app is made of a smaller plan, with no other change
to the app's workflows (`smallerPlan` in `change-scope.ts`). Its `docs/ci.md` has to say so. In an app
without a `schedule` every PR keeps the plan it had.

| A PR that changes only | Runs |
| --- | --- |
| Documentation, `.claude/`, `foundation.json`, unit tests, and the release and gate scripts listed in `change-scope.ts` | `check` |
| Browser test helpers directly in `e2e/`, with or without specs and the files above other than unit tests, if that comes to at most 8 specs | `check`, except the packages' unit tests and builds, and those specs |

Anything else keeps the plan it had, and one such file is enough. So do a unit test that needs
Postgres (`*.integration.test.ts`) or lies among the routes, a test or script that any other kind of
file names, and a deletion. Add a script to that list only if `check` tests it and a full run would
not test it any further.

A PR can also go without the Android build when it changes nothing that build uses (`needsAndroid` in
`change-scope.ts`). This one needs a change to the app's `ci.yml` as well, and until then every PR
builds as before:

- the `reuse` job passes on the output `android`, and gives `pr-ci-reuse.ts` the output
  `expected_android` as `EXPECTED_ANDROID`
- `android-build` also needs `needs.reuse.outputs.android != 'false'`
- the gate gets the output `android` as `BUILD_ANDROID`

The rules list what may change without a build: the web app's source, the server, the browser tests,
documentation, the stack's files and most scripts. Anything else builds, and so do a deletion, a file
that the build's own setup names, such as an import of `vite.config.ts`, and the `run e2e` label. A
script that the Android job itself starts has to be added to the rules. `check` still bundles the web
app, but only for the dev channel, so a fault in just the stable or preview bundle shows in the next
full run on `main`, which always builds. A release never takes a PR without an Android build for a
full pass, and neither does a second approval of the same commit, which runs everything again.

For releases, a full run has failed as soon as one of its jobs has failed or was cancelled, also while
the others or the repeats still run. A skipped job alone does not count.

`tools/watch-full-runs.ts` does what a workflow can't: it files a failed run on the app's board, tells
its orchestrator, reports flakes, and notices runs that are late, stuck or incomplete. On GitHub it
can do two things, each at most once per commit and with the owner's `gh` sign-in: rerun the failed
jobs of a full run, and start `ci.yml` on `main` when a merge has waited 5 hours for a full run.

This repository is public, so the boards and threads it writes to are in a config file kept
elsewhere. `configSchema` in the tool describes it, and a missing or broken one is an error. To
install the timer, which also starts whenever the server boots, with the owner's approval:

1. Put `CONFIG=<absolute path of the config>` and `ALERT_THREAD=<thread to tell when it breaks>` in
   `~/.config/foundation/full-runs.env`.
2. Run `pnpm install` in the primary checkout, which the units run from.
3. Copy `tools/units/full-runs.service`, `full-runs.timer` and `full-runs-failed.service` to
   `~/.config/systemd/user/`, then run `systemctl --user daemon-reload` and
   `systemctl --user enable --now full-runs.timer`.

Everything that uses the owner's sign-in shares GitHub's 5,000 requests an hour. The tool names the
ETag of each earlier answer (`tools/github-quota.ts`), because an unchanged one is not counted. When
the limit is reached, it asks nothing more until the time that GitHub gives, and goes on from there.
That is a problem to report only once an app has not been checked for over 2 hours.

`--status` changes nothing. It prints the last full run of each app and what blocks its releases, and
fails if the checks themselves have stopped. `systemctl --user disable --now full-runs.timer` turns
the tool off; releases still refuse a commit whose full run failed.

[docs/turn-queue.md](docs/turn-queue.md) describes the test queue, which Fetch also takes part in with
its own code.
