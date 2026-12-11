// Regression tests of the private dependency steps of .github/workflows/node-ci.yml: which steps can see the checkout
// token, the check step's validation and the cleanup step. The embedded node scripts run locally; no network, no Actions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseYaml, type Yaml, type YamlMap } from './yaml.ts';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/node-ci.yml', import.meta.url), 'utf8');
const SHA = 'afcff1ef289a825a6f3df5b7df1117f37ca9331f';
const OWNER = 'example-org';
const TOKEN_REF = 'secrets.checkout-token';
const MISSING_TOKEN = '::error::private-dependencies is set but the checkout-token secret is absent or a placeholder: '
  + 'pass a Contents:read token for those repositories.';

function isMap(v: Yaml | undefined): v is YamlMap {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function steps(): YamlMap[] {
  const doc = parseYaml(WORKFLOW).value;
  const jobs = isMap(doc) ? doc['jobs'] : undefined;
  const verify = isMap(jobs) ? jobs['verify'] : undefined;
  const list = isMap(verify) ? verify['steps'] : undefined;
  assert.ok(Array.isArray(list), 'jobs.verify.steps is not a list');
  return list.filter(isMap);
}

function step(name: string): YamlMap {
  const found = steps().find((s) => s['name'] === name);
  assert.ok(found, `no step named ${name}`);
  return found;
}

function field(map: YamlMap, key: string): string {
  const value = map[key];
  assert.equal(typeof value, 'string', `${key} is not a string`);
  return String(value);
}

/** The node script of a step's `node --input-type=module <<'NODE'` heredoc. */
function heredoc(s: YamlMap): string {
  const run = field(s, 'run');
  const start = run.indexOf("<<'NODE'\n");
  const end = run.lastIndexOf('\nNODE');
  assert.ok(start >= 0 && end > start, 'run has no NODE heredoc');
  return run.slice(start + "<<'NODE'\n".length, end);
}

interface Result { code: number | null; out: string }

function runScript(script: string, env: Record<string, string>): Result {
  const r = spawnSync(process.execPath, ['--input-type=module'], { input: script, encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function guard(dependencies: string, hasToken: boolean): Result {
  return runScript(heredoc(step('Check private dependencies')), {
    CI_PRIVATE_DEPENDENCIES: dependencies,
    CI_HAS_TOKEN: String(hasToken),
    GITHUB_REPOSITORY_OWNER: OWNER,
  });
}

function entry(path: string): string {
  return JSON.stringify([{ repository: `${OWNER}/library`, ref: SHA, path }]);
}

test('only the checkout steps receive the token; the check step gets a boolean', () => {
  const referencing = steps().filter((s) => JSON.stringify(s).includes(TOKEN_REF)).map((s) => String(s['name']));
  assert.deepEqual(referencing, ['Check private dependencies', ...[1, 2, 3, 4].map((n) => `Check out private dependency ${n}`)]);
  const check = step('Check private dependencies');
  const env = check['env'];
  assert.ok(isMap(env));
  assert.deepEqual(Object.keys(env).sort(), ['CI_HAS_TOKEN', 'CI_PRIVATE_DEPENDENCIES']);
  assert.equal(field(env, 'CI_HAS_TOKEN'), `\${{ ${TOKEN_REF} != '' && !startsWith(${TOKEN_REF}, 'NOT_CONFIGURED') }}`);
  assert.ok(!field(check, 'run').includes('${{'), 'the check script interpolates an expression');
  for (const n of [1, 2, 3, 4]) {
    const checkout = step(`Check out private dependency ${n}`);
    const w = checkout['with'];
    assert.ok(isMap(w));
    assert.equal(w['token'], `\${{ ${TOKEN_REF} }}`);
    assert.equal(w['persist-credentials'], 'false');
    assert.match(field(checkout, 'uses'), /^actions\/checkout@[0-9a-f]{40}\b/);
  }
});

test('every action the workflow uses is pinned by a full commit SHA with a version comment', () => {
  const uses = steps().map((s) => s['uses']).filter((u): u is string => typeof u === 'string');
  assert.ok(uses.length >= 6, `expected the 2 setup and 4 private checkout actions, found ${uses.length}`);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
  const lines = WORKFLOW.split(/\r?\n/).filter((l) => /^\s*(- )?uses:/.test(l));
  assert.equal(lines.length, uses.length);
  for (const line of lines) assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, line);
});

test('check step: a valid list with a token passes; an empty list needs no token', () => {
  assert.deepEqual(guard(entry('private-dependencies/library'), true), { code: 0, out: '' });
  assert.deepEqual(guard(' [ ]\n', false), { code: 0, out: '' });
});

test('check step: a missing or placeholder token fails with the fixed message', () => {
  assert.deepEqual(guard(entry('private-dependencies/library'), false), { code: 1, out: `${MISSING_TOKEN}\n` });
});

test('check step: paths with ., .. or .git segments (any case) are rejected', () => {
  const message = '::error::private-dependencies[0].path must be a relative path without ., .. or .git segments.\n';
  for (const path of ['../library', 'a/./b', '/etc', 'a//b', '.git', 'library/.git/hooks', 'library/.GIT', 'a\\b']) {
    assert.deepEqual(guard(entry(path), true), { code: 1, out: message }, path);
  }
});

test('check and cleanup scripts share the same entry limit, segment pattern and path rule', () => {
  const shared = (script: string): string[] => {
    const lines = script.split('\n').map((l) => l.trim());
    const pick = (pattern: RegExp): string => {
      const found = lines.map((l) => pattern.exec(l)?.[0]).find((m) => m !== undefined);
      assert.ok(found !== undefined, `no match for ${pattern}`);
      return found;
    };
    return [pick(/^const limit = .*;$/), pick(/^const segment = .*;$/), pick(/path\.split\('\/'\)\.every\(.*?\)\)/)];
  };
  const check = shared(heredoc(step('Check private dependencies')));
  assert.deepEqual(shared(heredoc(step('Remove private dependencies'))), check);
  assert.equal(check[0], 'const limit = 4;');
  assert.match(check[2], /\.git/);
});

test('cleanup step: runs always, reads only env, removes valid paths and skips missing and invalid ones', (t) => {
  const cleanup = step('Remove private dependencies');
  assert.equal(cleanup['if'], "always() && inputs.private-dependencies != '[]'");
  assert.ok(!field(cleanup, 'run').includes('${{'), 'the cleanup script interpolates an expression');
  const env = cleanup['env'];
  assert.ok(isMap(env));
  assert.deepEqual(Object.keys(env), ['CI_PRIVATE_DEPENDENCIES']);

  const root = mkdtempSync(join(tmpdir(), 'node-ci-cleanup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(join(workspace, 'private-dependencies', 'library', 'src'), { recursive: true });
  mkdirSync(join(root, 'outside'));
  const list = JSON.stringify([
    { repository: `${OWNER}/library`, ref: SHA, path: 'private-dependencies/library' },
    { repository: `${OWNER}/absent`, ref: SHA, path: 'private-dependencies/absent' },
    { repository: `${OWNER}/escape`, ref: SHA, path: '../outside' },
  ]);
  const r = runScript(heredoc(cleanup), { CI_PRIVATE_DEPENDENCIES: list, GITHUB_WORKSPACE: workspace });
  assert.deepEqual(r, { code: 0, out: '' });
  assert.equal(existsSync(join(workspace, 'private-dependencies', 'library')), false);
  assert.equal(existsSync(join(root, 'outside')), true);
  assert.deepEqual(runScript(heredoc(cleanup), { CI_PRIVATE_DEPENDENCIES: 'not json', GITHUB_WORKSPACE: workspace }), { code: 0, out: '' });
});
