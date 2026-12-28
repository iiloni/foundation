import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSyncPr } from '../tools/sync-pr.ts';

const url = 'https://github.com/iiloni/acme/pull/7';
const pr = {
  repo: 'iiloni/acme',
  branch: 'foundation/sync',
  head: 'abc',
  title: 'chore: sync',
  body: 'Body',
};
const MAINTENANCE = 'add maintenance';
const APPROVE = 'add merge on pass';
const WITHDRAW = 'remove merge on pass';

/**
 * A stand-in for GitHub. Each step starts the runs that `starts` gives it, by conclusion, and they
 * are listed from the second look on. `open` holds the labels of a PR that was already there.
 */
function github({
  open,
  starts = {},
  failedLooks = 0,
  required = 'validation',
}: {
  open?: string[];
  starts?: Record<string, (string | null)[]>;
  failedLooks?: number;
  /** The check that `main` requires. */
  required?: string;
} = {}) {
  const steps: string[] = [];
  const runs: { id: number; conclusion: string | null; from: number }[] = [];
  let looks = 0;
  let waited = 0;
  const step = (name: string, usual: (string | null)[]) => {
    steps.push(name);
    for (const conclusion of starts[name] ?? usual)
      runs.push({ id: runs.length + 1, conclusion, from: looks + 2 });
  };
  const gh = (...args: string[]) => {
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    if (args[1] === 'repos/iiloni/acme/rules/branches/main') {
      const parameters = { required_status_checks: [{ context: required }] };
      return JSON.stringify(required ? [{ type: 'deletion' }, { parameters }] : []);
    }
    if (args[0] === 'api') {
      assert.match(
        args[1],
        /^repos\/iiloni\/acme\/actions\/workflows\/ci\.yml\/runs\?head_sha=abc&/,
      );
      looks++;
      if (looks <= failedLooks) throw new Error('HTTP 502');
      return JSON.stringify({ workflow_runs: runs.filter(({ from }) => looks >= from) });
    }
    assert.equal(value('--repo'), pr.repo);
    if (args[1] === 'list') {
      // The push that came before has started a run of its own.
      if (open) step('push', [null]);
      const listed = (address: string, names: string[], isCrossRepository: boolean) => ({
        url: address,
        labels: names.map((name) => ({ name })),
        isCrossRepository,
      });
      // A fork's PR from a branch of the same name, which no step may touch.
      const fork = listed(`${url}0`, ['maintenance', 'merge on pass'], true);
      return JSON.stringify(open ? [fork, listed(url, open, false)] : [fork]);
    }
    if (args[1] === 'create') {
      assert.ok(!args.includes('--label'));
      step('create', [null]);
      return url;
    }
    assert.equal(args[2], url);
    if (args[1] === 'merge') step('auto-merge', []);
    else if (args.includes('--add-label')) {
      const label = value('--add-label');
      step(`add ${label}`, [label === 'maintenance' ? 'skipped' : null]);
    } else if (args.includes('--remove-label')) step(`remove ${value('--remove-label')}`, [null]);
    else step('edit', []);
    return '';
  };
  const sleep = async (ms: number) => {
    waited += ms;
    steps.push('wait');
  };
  /** The steps, with a wait of any length as one. */
  const order = () => steps.filter((name, at) => name !== 'wait' || steps[at - 1] !== 'wait');
  return { gh, sleep, order, count: () => ({ looks, waited }) };
}

const labelled = ['create', 'wait', MAINTENANCE, 'wait', APPROVE, 'wait', 'auto-merge', 'wait'];
const fix = [WITHDRAW, 'wait', APPROVE, 'wait'];

test('a new PR gets each label only once the run before it is listed', async () => {
  const { gh, sleep, order, count } = github();
  assert.equal(await openSyncPr(gh, pr, sleep), url);
  assert.deepEqual(order(), labelled);
  assert.equal(count().looks, 7);
});

test('a skipped run that ends up the newest is replaced', async () => {
  let approvals = 0;
  const { gh, sleep, order } = github({
    starts: {
      get [APPROVE]() {
        return approvals++ ? [null] : [null, 'skipped'];
      },
    },
  });
  assert.equal(await openSyncPr(gh, pr, sleep), url);
  assert.deepEqual(order(), [...labelled, ...fix]);
});

test('it gives up on a newest run that stays skipped, and says so', async () => {
  const { gh, sleep, order } = github({ starts: { [APPROVE]: [null, 'skipped'] } });
  await assert.rejects(openSyncPr(gh, pr, sleep), {
    message: `${url} is open but may never merge: its newest CI run is still a skipped or cancelled one after 3 fixes. Run this again to finish it.`,
  });
  assert.deepEqual(order(), [...labelled, ...fix, ...fix, ...fix]);
});

test('it adds no label when no run is listed, and stops waiting after two minutes', async () => {
  const { gh, sleep, order, count } = github({ starts: { create: [] } });
  await assert.rejects(openSyncPr(gh, pr, sleep), /no CI run was listed after the push/);
  assert.deepEqual(order(), ['create', 'wait']);
  assert.deepEqual(count(), { looks: 8, waited: 120_000 });
});

test('refreshing a PR that has its labels neither waits nor touches them', async () => {
  const { gh, sleep, order, count } = github({ open: ['maintenance', 'merge on pass'] });
  assert.equal(await openSyncPr(gh, pr, sleep), url);
  assert.deepEqual(order(), ['push', 'edit', 'auto-merge']);
  assert.equal(count().looks, 0);
});

test('running it again finishes a PR that an interrupted run left without labels', async () => {
  const none = github({ open: [] });
  await openSyncPr(none.gh, pr, none.sleep);
  assert.deepEqual(none.order(), ['push', 'edit', ...labelled.slice(1)]);

  const half = github({ open: ['maintenance'] });
  await openSyncPr(half.gh, pr, half.sleep);
  assert.deepEqual(half.order(), ['push', 'edit', 'wait', ...labelled.slice(4)]);
});

test('a look that fails is made up for by the next', async () => {
  const { gh, sleep, order } = github({ failedLooks: 2 });
  assert.equal(await openSyncPr(gh, pr, sleep), url);
  assert.deepEqual(order(), labelled);
});

test('it approves nothing in an app whose main branch does not wait for CI', async () => {
  for (const required of ['', 'lint']) {
    const fresh = github({ required });
    await assert.rejects(openSyncPr(fresh.gh, pr, fresh.sleep), /does not require `validation`/);
    assert.deepEqual(fresh.order(), ['create']);

    const approved = github({ required, open: ['maintenance', 'merge on pass'] });
    await assert.rejects(openSyncPr(approved.gh, pr, approved.sleep), /does not require/);
    assert.deepEqual(approved.order(), ['push', 'edit']);
  }
});
