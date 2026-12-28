// Opens an app's sync PR, or refreshes the open one, so that it merges once CI passes.
//
// GitHub counts a required check only from the workflow's newest run on the commit. In the apps,
// every label starts a run of `ci.yml`, and the run for a label that CI does not care about is
// skipped. Labels sent together with a new PR start their runs in any order, so a skipped one can
// end up the newest, and then the PR passes and never merges. So each label waits for the run of
// the step before it, and `merge on pass` comes last.
import { setTimeout } from 'node:timers/promises';

export const APPROVAL = 'merge on pass';
/** In the order in which they are added. */
const LABELS = ['maintenance', APPROVAL];
const FIXES = 3;
/** Seconds before each look at an app's runs: two minutes and eight requests at most per wait. */
const LOOKS = [3, 5, 7, 10, 15, 20, 30, 30];
/** A skipped run is over within seconds, and so is a late one listed. */
const SETTLE = 10;

type Rule = { parameters?: { required_status_checks?: { context: string }[] } };
type Run = { id: number; conclusion: string | null };
export type SyncPr = { repo: string; branch: string; head: string; title: string; body: string };

/** `gh` runs the command and returns what it printed. */
export async function openSyncPr(
  gh: (...args: string[]) => string,
  { repo, branch, head, title, body }: SyncPr,
  sleep: (ms: number) => Promise<unknown> = setTimeout,
) {
  const pr = (...args: string[]) => gh('pr', ...args, '--repo', repo);
  const text = ['--title', title, '--body', body];
  const search = ['--head', branch, '--state', 'open', '--limit', '1000'];
  const found: { url: string; labels: { name: string }[]; isCrossRepository: boolean }[] =
    JSON.parse(pr('list', ...search, '--json', 'url,labels,isCrossRepository'));
  // GitHub also lists PRs from forks' branches of that name.
  const open = found.find(({ isCrossRepository }) => isCrossRepository === false);
  let url = open?.url;
  if (url) pr('edit', url, ...text);
  else url = pr('create', '--base', 'main', '--head', branch, ...text);
  const missing = LABELS.filter((label) => !open?.labels.some(({ name }) => name === label));

  // The newest run comes first.
  let runs: Run[] = [];
  /** Whether the runs could be read. The next look makes up for one that failed. */
  const look = () => {
    const query = `head_sha=${head}&event=pull_request&per_page=30`;
    try {
      const answer = gh('api', `repos/${repo}/actions/workflows/ci.yml/runs?${query}`);
      runs = (JSON.parse(answer).workflow_runs as Run[]).sort((a, b) => b.id - a.id);
      return true;
    } catch {
      return false;
    }
  };
  const newRun = async (cause: string) => {
    const known = new Set(runs.map(({ id }) => id));
    for (const seconds of LOOKS) {
      await sleep(seconds * 1000);
      if (look() && runs.some(({ id }) => !known.has(id))) return;
    }
    throw new Error(`no CI run was listed after ${cause}`);
  };
  /** Whether the newest run is one whose `validation` GitHub will count. */
  const newestCounts = async () => {
    for (const _ of LOOKS) {
      const before = runs[0].id;
      await sleep(SETTLE * 1000);
      if (look() && runs[0]?.id === before)
        return !['skipped', 'cancelled'].includes(runs[0].conclusion ?? '');
    }
    throw new Error('its newest CI run could not be determined');
  };

  try {
    // Where `main` requires no check, `gh pr merge --auto` merges at once, whatever CI says.
    const rules: Rule[] = JSON.parse(gh('api', `repos/${repo}/rules/branches/main`));
    const required = rules.flatMap(({ parameters }) => parameters?.required_status_checks ?? []);
    if (!required.some(({ context }) => context === 'validation'))
      throw new Error("the app's main branch does not require `validation`");
    if (missing.length) await newRun('the push');
    for (const label of missing) {
      pr('edit', url, '--add-label', label);
      await newRun(`adding "${label}"`);
    }
    pr('merge', url, '--auto', '--squash', '--subject', title);
    // A push to a PR that had its labels starts one run, so there is nothing to check.
    if (!missing.length) return url;

    for (let fixes = 0; !(await newestCounts()); fixes++) {
      if (fixes === FIXES)
        throw new Error(
          `its newest CI run is still a skipped or cancelled one after ${FIXES} fixes`,
        );
      pr('edit', url, '--remove-label', APPROVAL);
      await newRun(`removing "${APPROVAL}"`);
      pr('edit', url, '--add-label', APPROVAL);
      await newRun(`adding "${APPROVAL}"`);
    }
    return url;
  } catch (error) {
    const reason = error instanceof Error ? error.message : error;
    throw new Error(`${url} is open but may never merge: ${reason}. Run this again to finish it.`);
  }
}
