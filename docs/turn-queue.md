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
- **Slots:** a quarter of the logical CPUs, up to four, on a host with at least 12 logical CPUs and
  24 GiB of RAM; one otherwise. `DEV_TEST_SLOTS` overrides it for every repo, and `<APP>_TEST_SLOTS`
  for one.
