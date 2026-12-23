import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { render } from '../files/scripts/foundation.ts';
import { apps } from '../tools/apps.ts';

const root = resolve(import.meta.dirname, '..');
const files = readdirSync(join(root, 'files'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name).slice(join(root, 'files/').length));

// Names differ in length and in alphabetical order, so a line that fits or an import that sorts
// for Acme may not for Bounce. Without this, that first shows up as a sync PR failing lint.
for (const app of apps) {
  test(`copies pass lint with ${app.name}'s names in them`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'foundation-render-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const config = JSON.parse(readFileSync(join(root, 'biome.json'), 'utf8'));
    writeFileSync(join(dir, 'biome.json'), JSON.stringify({ ...config, vcs: undefined }));
    for (const path of files) {
      const target = join(dir, render(path, app));
      mkdirSync(dirname(target), { recursive: true });
      const text = readFileSync(join(root, 'files', path), 'utf8');
      // The tool names Acme in order to replace it, so it is the one file copied as it is.
      if (path !== 'scripts/foundation.ts') {
        assert.doesNotMatch(render(text, app), /acme/i, `${path} keeps a form of Acme's name`);
      }
      writeFileSync(target, path === 'scripts/foundation.ts' ? text : render(text, app));
    }
    const biome = join(root, 'node_modules/.bin/biome');
    const result = spawnSync(biome, ['check', 'scripts', 'e2e', 'apps'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
}
