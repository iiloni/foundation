# The host-wide test queue

Heavy runs (`check`, `test`, `build`, `e2e`) from every repo on a host take turns in one pool. Catch,
Throw, Bounce and Dial share `files/scripts/turn-queue.sh`. Fetch shares no code with them and has its
own implementation, so what follows is a contract: change it only in every repo at once.

- **Not queued:** `dev.sh android`, in every repo. Whoever runs it is waiting to try the app, so it must
  never wait for a slot. It may wait for a build in progress in its own checkout, as Fetch's does.
- **Directory:** `$DEV_TURN_DIR`, by default `dev-turn-slots-<uid>` under `$XDG_RUNTIME_DIR`, else
  `$TMPDIR`, else `/tmp`. Mode 700 and owned by the user, which every run verifies.
- **Files:** `queue.lock` is the gate, and `slot-1.lock` to `slot-N.lock` are the slots, all held with
  `flock`. A slot's holder writes one line in it saying what is running and where. Never unlink any of
  them: a waiter could still be locking the original inode.
- **Order:** the checkout's own lock, then any pool private to one repo (as Fetch has), then
  `queue.lock`, then a slot. Taking them in another order can deadlock.
- **Gate:** only the holder of `queue.lock` looks for a slot, and it releases the gate once it has one.
  That keeps the queue first come, first served. Nothing may wait at the gate for something other than
  a slot, since every repo behind it would wait too.
- **Memory:** a run waits for free memory before it takes `queue.lock`, holding nothing but its
  checkout's lock and any private pool. Once it has a slot, and before it releases the gate or writes
  its line, it may look once more. If the memory is gone, it gives both back and waits outside again.
  How much a run needs, and whether it looks at all, is up to each repo. The web apps ask for 6 GB for
  `check` and `build`, 5 GB for `e2e` and 4 GB for `test` (`turn-queue.sh`), and for more when swap is
  nearly full, but never for more than a quarter of the machine's memory. They give up after half an
  hour. They also set memory aside for every held slot whose line is less than three minutes old,
  whichever repo wrote it: as much as that run would ask for when the line is new, and steadily less
  until nothing is left, as what the run has taken by then is no longer available anyway. So write
  the line when a run gets its slot and not again later.
  `DEV_RUN_MEMORY_MB` overrides the amounts for the web apps, and 0 turns their check off.
- **Slots:** a quarter of the logical CPUs, up to four, on a host with at least 12 logical CPUs and
  24 GiB of RAM; one otherwise. `DEV_TEST_SLOTS` overrides it for every repo, and `<APP>_TEST_SLOTS`
  for one.

## Turns with the emulator

Only one Android emulator runs on a host at a time, whichever repo starts it. In the web apps,
`./scripts/android-device.sh start` starts one for the checkout and prints its serial, and `stop`
ends it and deletes its virtual device. `start` again gives the running one more time. Fetch's `e2e`
starts its own. Nobody starts one in another way on a shared host.

- **Files:** `fetch-emulator-queue.lock` is the line and `fetch-emulator.lock` the turn, in the
  queue's directory and held with `flock`. Whoever has the turn writes `<pid> <what> in <checkout>
  since <HH:MM>` in its file.
- **Order:** the checkout's own lock, then the line, then the turn. The first in line gives up the
  line once it has the turn, and keeps the turn until its emulator has ended.
- **An emulator without a turn,** such as one that Fetch kept or that someone started by hand, also
  has to go first. Nobody waits for that with the turn. The web apps leave the line then too, as only
  Fetch's own runs end one that Fetch kept.
- **Memory:** the web apps wait for 7 GB, for at most half an hour, holding neither the line nor the
  turn. They limit the emulator to 8 GB (`memory-limit.sh`). It grows for as long as it is used, so a
  long session can reach that. The next `start` or `stop` then says so.
- **How long to wait:** `start` gives up after an hour without a turn.
- **A forgotten emulator** of a web app ends by itself: half an hour after the last `start` if anyone
  waits for a turn, and an hour after it in any case. While someone waits, `start` gives no more time,
  so nobody waits longer than half an hour for it. It also ends when its checkout is removed, and with
  the agent that started it. The process that holds the turn sees to all of this, and is no part of
  the shell that ran `start`.
- **Not counted:** the runs and builds that wait for memory do not set any aside for a web app's
  emulator that has yet to grow. They see what it uses by then.
