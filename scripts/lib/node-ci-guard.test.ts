// Regression tests of the private dependency steps of .github/workflows/node-ci.yml: which step can see the checkout
// token, the single checkout step (validation, git fetch, manifest) and the cleanup step that reads only the manifest.
// The embedded node scripts run locally against a bare repository on disk; no network, no Actions.
// Also the Verify step: its real run text executes with bash, for its CPU priority and its shell semantics.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseYaml, type Yaml, type YamlMap } from './yaml.ts';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/node-ci.yml', import.meta.url), 'utf8');
const OWNER = 'example-org';
const TOKEN_REF = 'secrets.checkout-token';
const CHECKOUT = 'Check out private dependencies';
const REMOVE = 'Remove private dependencies';
const VERIFY = 'Verify';
const FAKE_TOKEN = 'fake-token-for-tests-0123456789';
const FAKE_HEADER = Buffer.from(`x-access-token:${FAKE_TOKEN}`).toString('base64');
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

function envOf(s: YamlMap): YamlMap {
  const env = s['env'];
  assert.ok(isMap(env), `${String(s['name'])} has no env`);
  return env;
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

function runScript(script: string, cwd: string, env: Record<string, string>): Result {
  const r = spawnSync(process.execPath, ['--input-type=module'], { input: script, cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

interface Fixture {
  root: string;
  workspace: string;
  temp: string;
  sha: string;
  /** Environment of the workflow's own variables plus a git configuration that maps the library's GitHub URL to a bare repository. */
  env: Record<string, string>;
}

/** A scratch directory with a bare repository standing for https://github.com/example-org/library; removed when the test ends. */
function fixture(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'node-ci-deps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bare = join(root, 'bare.git');
  const config = join(root, 'gitconfig');
  writeFileSync(config, [
    '[user]', '\tname = Fixture', '\temail = fixture@example.invalid',
    '[commit]', '\tgpgsign = false',
    '[init]', '\tdefaultBranch = main',
    `[url "${pathToFileURL(bare).href}"]`, `\tinsteadOf = https://github.com/${OWNER}/library`, '',
  ].join('\n'));
  const env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, args: string[]): string => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, ['init', '-q']);
  writeFileSync(join(source, 'index.txt'), 'library\n');
  git(source, ['add', '.']);
  git(source, ['commit', '-q', '-m', 'library']);
  const sha = git(source, ['rev-parse', 'HEAD']);
  git(root, ['clone', '-q', '--bare', source, bare]);
  git(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const workspace = join(root, 'workspace');
  const temp = join(root, 'runner-temp');
  mkdirSync(workspace);
  mkdirSync(temp);
  return { root, workspace, temp, sha, env: { ...env, GITHUB_REPOSITORY_OWNER: OWNER, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temp } };
}

function manifest(f: Fixture): string {
  return join(f.temp, 'private-dependencies.paths');
}

function checkout(f: Fixture, dependencies: string, token: string = FAKE_TOKEN): Result {
  return runScript(heredoc(step(CHECKOUT)), f.root, { ...f.env, CI_PRIVATE_DEPENDENCIES: dependencies, CI_CHECKOUT_TOKEN: token });
}

function entry(sha: string, path: string, repository = `${OWNER}/library`): { repository: string; ref: string; path: string } {
  return { repository, ref: sha, path };
}

function list(...entries: { repository: string; ref: string; path: string }[]): string {
  return JSON.stringify(entries);
}

function localExtraHeader(directory: string, env: Record<string, string>): { status: number | null; stdout: string } {
  const r = spawnSync('git', ['config', '--local', '--get-regexp', 'extraheader'], { cwd: directory, encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: r.status, stdout: r.stdout };
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' }).map((p) => join(directory, p)).filter((p) => statSync(p).isFile());
}

/** Files under a checkout's .git that hold the fake token or its base64 header. */
function filesHoldingCredential(directory: string): string[] {
  return filesUnder(join(directory, '.git')).filter((file) => {
    const content = readFileSync(file, 'latin1');
    return content.includes(FAKE_TOKEN) || content.includes(FAKE_HEADER);
  });
}

/** The origin URL as stored in the checkout's .git/config, without the fixture's insteadOf rewriting. */
function originUrl(f: Fixture, directory: string): string {
  const env = { ...process.env, ...f.env, GIT_CONFIG_GLOBAL: join(f.root, 'none') };
  return spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: directory, encoding: 'utf8', env }).stdout.trim();
}

/** Git Bash on Windows, found from git itself: a bare `bash` can be System32's, which is the WSL launcher. */
function bashPath(): string {
  if (process.platform !== 'win32') return 'bash';
  const r = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'git --exec-path failed');
  const bash = join(r.stdout.trim(), '..', '..', '..', 'bin', 'bash.exe');
  assert.ok(existsSync(bash), `no Git Bash at ${bash}`);
  return bash;
}

/** The arguments GitHub gives bash for a `shell: bash` step whose run text is in step.sh. */
const STEP_ARGS = ['--noprofile', '--norc', '-eo', 'pipefail', 'step.sh'];

/** A scratch directory with the Verify step's run text in step.sh; removed when the test ends. */
function verifyDirectory(t: TestContext): string {
  const s = step(VERIFY);
  assert.equal(s['shell'], 'bash');
  const root = mkdtempSync(join(tmpdir(), 'node-ci-verify-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'step.sh'), field(s, 'run'));
  return root;
}

/** Runs the Verify step as GitHub does, with the caller's commands in CI_RUN. */
function verify(t: TestContext, commands: string, env: Record<string, string> = {}): Result {
  const root = verifyDirectory(t);
  const r = spawnSync(bashPath(), STEP_ARGS, {
    cwd: root, encoding: 'utf8', env: { ...process.env, ...env, CI_RUN: commands },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Signals a process group; signal 0 only asks. False when no process of the group is left. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

test('the workflow has one dependency step and one removal step, and no checkout action for dependencies', () => {
  const all = steps();
  assert.deepEqual(all.filter((s) => /private dependenc/i.test(String(s['name']))).map((s) => s['name']), [CHECKOUT, REMOVE]);
  assert.ok(!all.some((s) => /Check out private dependency/i.test(String(s['name']))), 'a numbered checkout step is left');
  const checkouts = all.filter((s) => typeof s['uses'] === 'string' && String(s['uses']).startsWith('actions/checkout@'));
  assert.equal(checkouts.length, 1, 'only the caller repository uses actions/checkout');
  const w = checkouts[0]?.['with'];
  assert.ok(isMap(w));
  assert.deepEqual(Object.keys(w).sort(), ['path', 'persist-credentials']);
  assert.ok(!WORKFLOW.includes('fromJSON(inputs.private-dependencies)'), 'a step still indexes the list by slot');
});

test('the token appears only in the env of the dependency step, which interpolates nothing into its script', () => {
  const lines = WORKFLOW.split(/\r?\n/).filter((l) => !l.trim().startsWith('#') && l.includes('secrets.'));
  assert.deepEqual(lines.map((l) => l.trim()), [`CI_CHECKOUT_TOKEN: \${{ ${TOKEN_REF} }}`]);
  assert.deepEqual(steps().filter((s) => JSON.stringify(s).includes(TOKEN_REF)).map((s) => s['name']), [CHECKOUT]);
  const checkoutStep = step(CHECKOUT);
  assert.equal(checkoutStep['if'], "inputs.private-dependencies != '[]'");
  assert.equal(checkoutStep['shell'], 'bash');
  assert.deepEqual(Object.keys(envOf(checkoutStep)).sort(), ['CI_CHECKOUT_TOKEN', 'CI_PRIVATE_DEPENDENCIES']);
  assert.equal(envOf(checkoutStep)['CI_PRIVATE_DEPENDENCIES'], '${{ inputs.private-dependencies }}');
  assert.ok(!field(checkoutStep, 'run').includes('${{'), 'the dependency script interpolates an expression');
});

test('every action the workflow uses is pinned by a full commit SHA with a version comment', () => {
  const uses = steps().map((s) => s['uses']).filter((u): u is string => typeof u === 'string');
  assert.equal(uses.length, 2, 'expected actions/checkout and actions/setup-node');
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
  const lines = WORKFLOW.split(/\r?\n/).filter((l) => /^\s*(- )?uses:/.test(l));
  assert.equal(lines.length, uses.length);
  for (const line of lines) assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, line);
});

test('the removal step never parses the list: it needs no env and holds no validation rule', () => {
  const remove = step(REMOVE);
  assert.equal(remove['if'], "always() && inputs.private-dependencies != '[]'");
  assert.equal(remove['env'], undefined);
  const run = field(remove, 'run');
  assert.ok(!run.includes('${{'), 'the removal script interpolates an expression');
  for (const forbidden of ['JSON.parse', 'CI_PRIVATE_DEPENDENCIES', 'segment', 'limit', '.git']) {
    assert.ok(!run.includes(forbidden), `the removal script contains ${forbidden}`);
  }
  assert.match(run, /private-dependencies\.paths/);
});

test('checkout step: an empty list needs no token and does nothing', (t) => {
  const f = fixture(t);
  assert.deepEqual(checkout(f, ' [ ]\n', ''), { code: 0, out: '' });
  assert.equal(existsSync(manifest(f)), false);
});

test('checkout step: a missing or placeholder token fails with the fixed message and creates nothing', (t) => {
  const f = fixture(t);
  for (const token of ['', 'NOT_CONFIGURED', 'not_configured_yet']) {
    assert.deepEqual(checkout(f, list(entry(f.sha, 'private-dependencies/library')), token), { code: 1, out: `${MISSING_TOKEN}\n` }, token);
  }
  assert.equal(existsSync(manifest(f)), false);
  assert.deepEqual(readdirSync(f.workspace), []);
});

test('checkout step: malformed lists, wrong owners, unpinned refs and unsafe paths fail before anything is created', (t) => {
  const f = fixture(t);
  const good = entry(f.sha, 'private-dependencies/library');
  const cases: [string, string, string][] = [
    ['not json', '::error::private-dependencies is not valid JSON.', 'not json'],
    ['not an array', '::error::private-dependencies must be a JSON array.', '{}'],
    ['extra key', '::error::private-dependencies[1] must have exactly repository, ref and path.', JSON.stringify([good, { ...good, token: 'x' }])],
    ['missing key', '::error::private-dependencies[1] must have exactly repository, ref and path.', JSON.stringify([good, { repository: good.repository, path: 'a' }])],
    ['other owner', '::error::private-dependencies[1].repository must be <caller owner>/<name>.', list(good, entry(f.sha, 'a', 'someone-else/library'))],
    ['branch ref', '::error::private-dependencies[1].ref must be a full 40-character commit SHA.', list(good, entry('main', 'a'))],
    ['short sha', '::error::private-dependencies[1].ref must be a full 40-character commit SHA.', list(good, entry(f.sha.slice(0, 12), 'a'))],
  ];
  for (const [label, message, dependencies] of cases) assert.deepEqual(checkout(f, dependencies), { code: 1, out: `${message}\n` }, label);
  const pathMessage = '::error::private-dependencies[1].path must be a relative path without ., .. or .git segments.\n';
  for (const path of ['../library', 'a/./b', '/etc', 'a//b', '.git', 'library/.git/hooks', 'library/.GIT', 'a\\b', '']) {
    assert.deepEqual(checkout(f, list(good, entry(f.sha, path))), { code: 1, out: pathMessage }, path);
  }
  assert.equal(existsSync(manifest(f)), false);
  assert.deepEqual(readdirSync(f.workspace), []);
});

test('checkout step: any number of entries is fetched at its pinned commit, with no credential left behind', (t) => {
  const f = fixture(t);
  const paths = ['private-dependencies/a', 'private-dependencies/b', 'c', 'd/e', 'f', 'g'];
  const r = checkout(f, list(...paths.map((p) => entry(f.sha, p))));
  assert.deepEqual(r, { code: 0, out: `::add-mask::${FAKE_TOKEN}\n::add-mask::${FAKE_HEADER}\n` });
  assert.deepEqual(readFileSync(manifest(f), 'utf8').split('\n'), [...paths, '']);
  for (const p of paths) {
    const directory = join(f.workspace, p);
    assert.equal(readFileSync(join(directory, 'index.txt'), 'utf8'), 'library\n', p);
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8', env: { ...process.env, ...f.env } });
    assert.equal(head.stdout.trim(), f.sha, p);
    const detached = spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: directory, encoding: 'utf8', env: { ...process.env, ...f.env } });
    assert.equal(detached.status, 1, `${p} is on a branch`);
    assert.deepEqual(localExtraHeader(directory, f.env), { status: 1, stdout: '' }, p);
    assert.deepEqual(filesHoldingCredential(directory), [], `${p} holds the credential`);
    assert.equal(originUrl(f, directory), `https://github.com/${OWNER}/library`, p);
  }
});

test('checkout step: a leftover repository at the path, with another origin, is replaced by the requested commit', (t) => {
  const f = fixture(t);
  const path = 'private-dependencies/library';
  const leftover = join(f.workspace, path);
  mkdirSync(leftover, { recursive: true });
  const git = (args: string[]): void => {
    const r = spawnSync('git', args, { cwd: leftover, encoding: 'utf8', env: { ...process.env, ...f.env } });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  };
  git(['init', '-q']);
  git(['remote', 'add', 'origin', 'https://github.com/example-org/elsewhere']);
  writeFileSync(join(leftover, 'stale.txt'), 'left by a dead run\n');
  const r = checkout(f, list(entry(f.sha, path)));
  assert.deepEqual(r, { code: 0, out: `::add-mask::${FAKE_TOKEN}\n::add-mask::${FAKE_HEADER}\n` });
  assert.equal(originUrl(f, leftover), `https://github.com/${OWNER}/library`);
  assert.equal(existsSync(join(leftover, 'stale.txt')), false);
  assert.equal(readFileSync(join(leftover, 'index.txt'), 'utf8'), 'library\n');
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: leftover, encoding: 'utf8', env: { ...process.env, ...f.env } });
  assert.equal(head.stdout.trim(), f.sha);
  assert.deepEqual(readFileSync(manifest(f), 'utf8').split('\n'), [path, '']);
});

test('checkout step: the credential tests catch a variant that stores the header in .git/config', (t) => {
  const f = fixture(t);
  const original = heredoc(step(CHECKOUT));
  const afterCheckout = "run(repository, ['checkout', '--detach', 'FETCH_HEAD'], directory);\n";
  assert.ok(original.includes(afterCheckout), 'the substitution anchor is gone from the script');
  const leaking = original.replace(
    afterCheckout,
    `${afterCheckout}            run(repository, ['config', 'http.extraheader', \`AUTHORIZATION: basic \${header}\`], directory);\n`,
  );
  assert.notEqual(leaking, original);
  const r = runScript(leaking, f.root, { ...f.env, CI_PRIVATE_DEPENDENCIES: list(entry(f.sha, 'leaky')), CI_CHECKOUT_TOKEN: FAKE_TOKEN });
  assert.deepEqual(r, {
    code: 1,
    out: `::add-mask::${FAKE_TOKEN}\n::add-mask::${FAKE_HEADER}\n::error::leaky kept an authorization header in its git configuration.\n`,
  });
  const directory = join(f.workspace, 'leaky');
  assert.equal(localExtraHeader(directory, f.env).status, 0, 'the extraheader check does not see the leak');
  assert.deepEqual(filesHoldingCredential(directory), [join(directory, '.git', 'config')], 'the file scan does not find the token');
});

interface Spawn { a: string[]; e: Record<string, string> }

/** Runs the checkout script (optionally altered) for one entry, recording the arguments and environment of every git spawn. */
function recordedCheckout(f: Fixture, alter: (script: string) => string = (s) => s): { r: Result; calls: Spawn[] } {
  const log = join(f.root, 'spawns.jsonl');
  const original = heredoc(step(CHECKOUT));
  const anchor = "import { spawnSync } from 'node:child_process';";
  assert.ok(original.includes(anchor), 'the substitution anchor is gone from the script');
  const wrapped = alter(original).replace(anchor, `import { spawnSync as real } from 'node:child_process';
import { appendFileSync as logTo } from 'node:fs';
const spawnSync = (c, a, o) => { logTo(${JSON.stringify(log)}, JSON.stringify({ a, e: o.env }) + '\\n'); return real(c, a, o); };`);
  const r = runScript(wrapped, f.root, { ...f.env, CI_PRIVATE_DEPENDENCIES: list(entry(f.sha, 'x')), CI_CHECKOUT_TOKEN: FAKE_TOKEN });
  return { r, calls: readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Spawn) };
}

/** Asserts that only the fetch child carries the header, through GIT_CONFIG_*, and that no argv or raw token env does. */
function assertOnlyFetchCarriesHeader(calls: Spawn[]): void {
  for (const c of calls) {
    assert.ok(!c.a.some((x) => x.includes(FAKE_TOKEN) || x.includes(FAKE_HEADER)), 'credential in argv');
    assert.ok(!('CI_CHECKOUT_TOKEN' in c.e) && !Object.values(c.e).some((v) => v.includes(FAKE_TOKEN)), 'raw token in env');
    const carries = Object.values(c.e).some((v) => v.includes(FAKE_HEADER));
    assert.equal(carries, c.a[0] === 'fetch', `${c.a[0]} header=${carries}`);
    assert.equal(c.e['GCM_INTERACTIVE'] === 'Never', c.a[0] === 'fetch', `${c.a[0]} GCM_INTERACTIVE=${c.e['GCM_INTERACTIVE']}`);
  }
  const env = calls.find((c) => c.a[0] === 'fetch')?.e;
  assert.ok(env, 'no fetch was spawned');
  assert.equal(env['GIT_CONFIG_COUNT'], '1');
  assert.equal(env['GIT_CONFIG_KEY_0'], 'http.https://github.com/.extraheader');
  assert.equal(env['GIT_CONFIG_VALUE_0'], `AUTHORIZATION: basic ${FAKE_HEADER}`);
  assert.equal(env['GIT_TERMINAL_PROMPT'], '0');
  assert.equal(env['GCM_INTERACTIVE'], 'Never');
}

test('checkout step: only the fetch child gets the header, via GIT_CONFIG_*; no argv or other child carries the credential', (t) => {
  const { r, calls } = recordedCheckout(fixture(t));
  assert.equal(r.code, 0, r.out);
  assertOnlyFetchCarriesHeader(calls);
});

test('checkout step: the spawn assertions catch a variant whose fetch does not get the header', (t) => {
  const fetchCall = "directory, authenticated);";
  const { r, calls } = recordedCheckout(fixture(t), (script) => {
    assert.ok(script.includes(fetchCall), 'the substitution anchor is gone from the script');
    return script.replace(fetchCall, 'directory, environment);');
  });
  assert.equal(r.code, 0, r.out);
  assert.throws(() => assertOnlyFetchCarriesHeader(calls), /fetch header=false/);
});

test('checkout step: a manifest left by an earlier run is replaced by this run\'s paths only', (t) => {
  const f = fixture(t);
  writeFileSync(manifest(f), 'stale/one\nprivate-dependencies/old\n');
  const paths = ['private-dependencies/a', 'b'];
  assert.equal(checkout(f, list(...paths.map((p) => entry(f.sha, p)))).code, 0);
  assert.deepEqual(readFileSync(manifest(f), 'utf8').split('\n'), [...paths, '']);
});

test('checkout step: a failed fetch stops the loop, names no token, and the manifest still lists every directory created', (t) => {
  const f = fixture(t);
  const absent = 'b'.repeat(40);
  const r = checkout(f, list(entry(f.sha, 'first'), entry(absent, 'second'), entry(f.sha, 'third')));
  assert.equal(r.code, 1);
  const lines = r.out.split('\n').filter((l) => l !== '');
  assert.deepEqual(lines.slice(0, 2), [`::add-mask::${FAKE_TOKEN}`, `::add-mask::${FAKE_HEADER}`]);
  assert.ok(lines.some((l) => l.startsWith('::error::') && l.includes(`${OWNER}/library`) && l.includes('fetch')), r.out);
  assert.ok(!lines.slice(2).some((l) => l.includes(FAKE_TOKEN) || l.includes(FAKE_HEADER)), 'the failure output carries the credential');
  assert.deepEqual(readFileSync(manifest(f), 'utf8').split('\n'), ['first', 'second', '']);
  assert.equal(existsSync(join(f.workspace, 'second')), true);
  assert.equal(existsSync(join(f.workspace, 'third')), false);
  assert.deepEqual(localExtraHeader(join(f.workspace, 'second'), f.env), { status: 1, stdout: '' });
});

test('removal step: removes exactly the manifest directories under the workspace, then the manifest', (t) => {
  const f = fixture(t);
  const remove = heredoc(step(REMOVE));
  const outside = join(f.root, 'outside');
  mkdirSync(join(f.workspace, 'private-dependencies', 'library', 'src'), { recursive: true });
  mkdirSync(join(f.workspace, 'private-dependencies', 'library-keep'));
  mkdirSync(join(f.workspace, 'other'));
  mkdirSync(join(f.workspace, 'nested', 'dep'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(manifest(f), [
    'private-dependencies/library', '', 'absent/path', '../outside', outside, '.', 'nested/dep', '',
  ].join('\r\n'));
  assert.deepEqual(runScript(remove, f.root, f.env), { code: 0, out: '' });
  assert.equal(existsSync(join(f.workspace, 'private-dependencies', 'library')), false);
  assert.equal(existsSync(join(f.workspace, 'nested', 'dep')), false);
  assert.equal(existsSync(join(f.workspace, 'private-dependencies', 'library-keep')), true, 'a sibling with the same prefix');
  assert.equal(existsSync(join(f.workspace, 'nested')), true, 'only the listed directory, not its parent');
  assert.equal(existsSync(join(f.workspace, 'other')), true);
  assert.equal(existsSync(outside), true, 'a path outside the workspace');
  assert.equal(existsSync(f.workspace), true, 'the workspace itself');
  assert.equal(existsSync(manifest(f)), false);
});

test('removal step: a missing manifest removes nothing; the checkout and removal steps end with no directory left', (t) => {
  const f = fixture(t);
  const remove = heredoc(step(REMOVE));
  mkdirSync(join(f.workspace, 'other'));
  assert.deepEqual(runScript(remove, f.root, f.env), { code: 0, out: '' });
  assert.equal(existsSync(join(f.workspace, 'other')), true);

  const failed = checkout(f, list(entry(f.sha, 'first'), entry('c'.repeat(40), 'second')));
  assert.equal(failed.code, 1);
  assert.deepEqual(runScript(remove, f.root, f.env), { code: 0, out: '' });
  assert.deepEqual(readdirSync(f.workspace), ['other']);
  assert.equal(existsSync(manifest(f)), false);
});

test('verify step: the commands and the processes they start run at low CPU priority', (t) => {
  // execSync goes through cmd.exe on Windows and sh elsewhere, as npm scripts and test runners do.
  const r = verify(t, `node -e 'console.log(os.getPriority()); child_process.execSync("node -p \\"os.getPriority()\\"", { stdio: "inherit" })'`);
  assert.equal(r.code, 0, r.out);
  const priorities = r.out.trim().split(/\r?\n/).map(Number);
  assert.equal(priorities.length, 2, r.out);
  for (const priority of priorities) assert.ok(priority >= 10, `priorities (child, grandchild): ${priorities.join(', ')}`);
});

test('verify step: the first failing command stops the rest and its exit code fails the step', (t) => {
  assert.deepEqual(verify(t, 'echo first\n(exit 7)\necho unreachable\n'), { code: 7, out: 'first\n' });
});

test('verify step: a failure inside a pipeline fails the step', (t) => {
  assert.deepEqual(verify(t, '(exit 3) | cat\necho unreachable\n'), { code: 3, out: '' });
});

test('verify step: the commands arrive through env only, with spaces, quotes and variables intact', (t) => {
  assert.equal(envOf(step(VERIFY))['CI_RUN'], '${{ inputs.run }}');
  assert.ok(!field(step(VERIFY), 'run').includes('${{'), 'the verify script interpolates an expression');
  const commands = `local_value="two  words"\nprintf '<%s>\\n' "$local_value" 'a "double" quote' "it's $FROM_ENV"\n`;
  assert.deepEqual(verify(t, commands, { FROM_ENV: `x  'y' "z" $HOME` }), {
    code: 0,
    out: `<two  words>\n<a "double" quote>\n<it's x  'y' "z" $HOME>\n`,
  });
});

test('verify step: a cancelled job starts no further command', {
  skip: process.platform === 'win32' && 'POSIX signals and process groups',
  timeout: 60_000,
}, async (t) => {
  const root = verifyDirectory(t);
  // The slow command ends when the test creates release, not after a fixed time; its own limit outlasts the test's timeout.
  const slow = "sh -c 'for i in $(seq 1200); do [ -e release ] && exit; sleep 0.1; done'";
  // detached: the step leads its own process group, so the test can see and end everything it started.
  const child = spawn(bashPath(), STEP_ARGS, {
    cwd: root, detached: true, stdio: 'ignore', env: { ...process.env, CI_RUN: `touch started\n${slow}\ntouch second\n` },
  });
  const { pid } = child;
  assert.ok(pid !== undefined, 'bash did not start');
  t.after(() => { signalGroup(pid, 'SIGKILL'); });
  const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
  // Every wait is bounded by the test's timeout, which aborts t.signal.
  const until = async (condition: () => boolean): Promise<void> => {
    while (!condition()) await delay(20, undefined, { signal: t.signal });
  };

  await until(() => existsSync(join(root, 'started')) || exited());
  assert.ok(!exited(), `the step ended before it was cancelled (exit ${child.exitCode}, signal ${child.signalCode})`);
  // On a cancelled or timed out job the runner signals only the step's own process, not its group.
  child.kill('SIGINT');
  child.kill('SIGTERM');
  await until(exited);
  writeFileSync(join(root, 'release'), '');
  await until(() => !signalGroup(pid, 0));
  assert.equal(existsSync(join(root, 'second')), false, 'the command after the cancelled one ran');
});
