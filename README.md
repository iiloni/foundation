# Foundation

The files that [Catch](https://github.com/iiloni/catch), [Throw](https://github.com/iiloni/throw),
[Bounce](https://github.com/iiloni/bounce) and [Dial](https://github.com/iiloni/dial) share, so a fix
made in one app reaches the others.

There is no package to install. Each app commits its own copies at their usual paths, with a
`foundation.json` that names the commit they came from and a hash of each. CI fails when a copy was
edited without going through here.

## How it works

- `files/` holds the shared files, laid out as they are in an app. They are real code for an app
  called Acme, so they lint, typecheck and run here as they are. Java is the exception: there is no
  Android project here, so each app's own build compiles and tests it. Syncing puts in each app's
  name, environment prefix, Java package and word for its records.
- `files/scripts/foundation.ts` is the tool, and is itself one of the shared files.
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

Both run on the development server, where the apps' checkouts sit beside this one.

- `node tools/rollout.ts [--app <slug>] [--dry-run]` opens or refreshes one sync PR per app that is
  behind. These PRs have a standing approval to merge when the app's CI passes, so the tool refuses
  to open one that changes anything but shared files.
- `node tools/port-check.ts [--since <date>] [--save]` lists fixes merged in one app whose file also
  exists in a sibling, for the code that is not shared.

[docs/turn-queue.md](docs/turn-queue.md) describes the test queue, which Fetch also takes part in with
its own code.
