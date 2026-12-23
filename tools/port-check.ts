// Lists fixes merged in one app that a sibling may still need.
//
//   node tools/port-check.ts --since <date>     look at a period
//   node tools/port-check.ts [--save]           look at what merged since the last --save
//
// It covers the files foundation does not share. A fix is listed when a sibling has a file at
// the same path without most of the lines the fix added. `old` is how many of the lines the fix
// replaced are still there: with most of them, the sibling very likely has the bug. Reading both
// is still needed.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { type AppEntry, apps, checkoutOf, fileOnMain, run } from './apps.ts';

const STATE = join(
  process.env.XDG_STATE_HOME || join(homedir(), '.local/state'),
  'foundation/port-check.json',
);
const { values } = parseArgs({
  options: { since: { type: 'string' }, save: { type: 'boolean' } },
});

const source = /\.(tsx?|mjs|css|sh|java|yml|patch)$/;
const ignored =
  /(\.(test|spec)\.|Test\.java$|routeTree\.gen|\/drizzle\/|packages\/shared\/src\/protocol)/;

/** Text with an app's names made neutral, so siblings' copies of a line compare equal. */
export function neutral(text: string, { slug, javaPackage }: AppEntry) {
  const name = slug[0].toUpperCase() + slug.slice(1);
  return text
    .replaceAll(javaPackage, 'org.iloni.acme')
    .replaceAll(javaPackage.replaceAll('.', '/'), 'org/iloni/acme')
    .replaceAll(slug.toUpperCase(), 'ACME')
    .replaceAll(name, 'Acme')
    .replace(new RegExp(`@${slug}/|\\b${slug}-|iiloni/${slug}\\b`, 'g'), (match) =>
      match.replace(slug, 'acme'),
    );
}

/** The substantial lines a diff adds (`+`) or takes out (`-`): braces and blanks match anywhere. */
export function diffLines(diff: string, sign: '+' | '-') {
  return diff
    .split('\n')
    .filter((line) => line.startsWith(sign) && !line.startsWith(sign.repeat(3)))
    .map((line) => line.slice(1).trim())
    .filter((line) => line.length > 8);
}

function main() {
  let state: Record<string, string> = {};
  try {
    state = JSON.parse(readFileSync(STATE, 'utf8'));
  } catch {
    // The first run has nothing saved.
  }
  const present = apps
    .filter((app) => {
      run(checkoutOf(app), 'git', 'fetch', '--quiet', 'origin', 'main');
      return fileOnMain(checkoutOf(app), 'package.json') !== null;
    })
    .map((app) => {
      const cwd = checkoutOf(app);
      const files = run(cwd, 'git', 'ls-tree', '-r', '--name-only', 'origin/main').split('\n');
      const lock = JSON.parse(fileOnMain(cwd, 'foundation.json') ?? '{"files":{}}');
      return {
        app,
        cwd,
        paths: new Map(files.map((path) => [neutral(path, app), path])),
        shared: new Set(Object.keys(lock.files)),
      };
    });

  for (const from of present) {
    const range = values.since
      ? ['origin/main', `--since=${values.since}`]
      : state[from.app.slug]
        ? [`${state[from.app.slug]}..origin/main`]
        : ['origin/main', '--since=2 days ago'];
    const commits = run(from.cwd, 'git', 'log', '--reverse', '--format=%h %s', ...range);
    for (const commit of commits.split('\n').filter(Boolean)) {
      const [sha, ...subject] = commit.split(' ');
      if (!/^(fix|perf|ci|test|chore|build)\b/.test(subject.join(' '))) continue;
      if (subject.join(' ').startsWith('chore(foundation)')) continue;
      const changed = run(from.cwd, 'git', 'show', '--format=', '--name-only', sha)
        .split('\n')
        .filter((path) => source.test(path) && !ignored.test(path));
      const lines: string[] = [];
      for (const to of present) {
        if (to === from) continue;
        const hits = changed.flatMap((path) => {
          const key = neutral(path, from.app);
          const twin = to.paths.get(key);
          if (!twin || (from.shared.has(key) && to.shared.has(key))) return [];
          const text = neutral(fileOnMain(to.cwd, twin) ?? '', to.app);
          const diff = run(from.cwd, 'git', 'show', '--format=', '--unified=0', sha, '--', path);
          const there = (lines: string[]) => lines.filter((line) => text.includes(line)).length;
          const added = diffLines(neutral(diff, from.app), '+');
          if (added.length && there(added) / added.length > 0.7) return [];
          const old = diffLines(neutral(diff, from.app), '-');
          return [`${twin} (${old.length ? `old ${there(old)}/${old.length}` : 'only adds'})`];
        });
        if (hits.length) lines.push(`  ${to.app.slug}: ${hits.join(', ')}`);
      }
      if (lines.length) console.log([`${from.app.slug} ${commit}`, ...lines].join('\n'));
    }
  }

  if (values.save) {
    const heads = present.map(({ app, cwd }) => [
      app.slug,
      run(cwd, 'git', 'rev-parse', 'origin/main'),
    ]);
    mkdirSync(dirname(STATE), { recursive: true });
    writeFileSync(
      STATE,
      `${JSON.stringify({ ...state, ...Object.fromEntries(heads) }, null, 2)}\n`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
