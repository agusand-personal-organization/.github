// Tests of skip-verified-push in .github/workflows/node-ci.yml: when the decision job and the suite run, what the decision
// job may touch, and its embedded script, which runs here against a local HTTP server that stands for the GitHub API.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envOf, field, heredoc, job, mapAt, step, steps, workflow } from './node-ci-workflow.ts';

const DECIDE = 'Compare the push with its pull request run';
const REPOSITORY = 'example-org/sample';
const FAKE_TOKEN = 'fake-token-for-tests-0123456789';
const PUSHED = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const BEFORE = 'f'.repeat(40);
const GRANT = 'the calling job must grant contents: read, actions: read and pull-requests: read';

const PULLS = `commits/${PUSHED}/pulls`;
const PUSHED_COMMIT = `git/commits/${PUSHED}`;
const HEAD_COMMIT = `git/commits/${HEAD}`;
const COMPARE = `compare/${HEAD}...${BEFORE}`;
const THIS_RUN = 'actions/runs/900';
const RUNS = `actions/workflows/7/runs?event=pull_request&head_sha=${HEAD}&per_page=100`;
const JOBS = 'actions/runs/801/jobs?per_page=100';

/** A pull_request run of the head commit, successful unless replaced. */
function run(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 801, run_number: 41, event: 'pull_request', head_sha: HEAD, status: 'completed', conclusion: 'success', ...over };
}

interface Answer { status?: number; body: unknown }
type Api = Record<string, Answer>;
interface Decision { code: number | null; out: string; output: string; requests: string[]; authorizations: Set<string | undefined> }

function pull(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { number: 12, merged_at: '2026-01-02T03:04:05Z', merge_commit_sha: PUSHED, head: { sha: HEAD }, ...over };
}

function success(name: string): { name: string; conclusion: string } {
  return { name, conclusion: 'success' };
}

const UBUNTU = success('tests / Node 24 / ubuntu-24.04');
const WINDOWS = success('tests / Node 24 / windows-2025');

/** Answers for a push whose content its pull request already verified, with some of them replaced. */
function api(over: Api = {}): Api {
  return {
    [PULLS]: { body: [pull()] },
    [PUSHED_COMMIT]: { body: { tree: { sha: TREE } } },
    [HEAD_COMMIT]: { body: { tree: { sha: TREE } } },
    [COMPARE]: { body: { status: 'behind', ahead_by: 0 } },
    [THIS_RUN]: { body: { workflow_id: 7 } },
    [RUNS]: { body: { workflow_runs: [run()] } },
    [JOBS]: { body: { jobs: [UBUNTU, WINDOWS] } },
    ...over,
  };
}

/** Runs the decision script as the job does, against the given answers; an unknown path answers 404. */
async function decide(t: TestContext, answers: Api, env: Record<string, string> = {}): Promise<Decision> {
  const script = heredoc(step(DECIDE, 'decide'));
  const root = mkdtempSync(join(tmpdir(), 'node-ci-skip-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const requests: string[] = [];
  const authorizations = new Set<string | undefined>();
  const server = createServer((request, response) => {
    const path = (request.url ?? '').replace(`/repos/${REPOSITORY}/`, '');
    requests.push(`${request.method} ${path}`);
    authorizations.add(request.headers.authorization);
    const { status = 200, body } = answers[path] ?? { status: 404, body: { message: 'Not Found' } };
    response.writeHead(status, { 'content-type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);

  const outputFile = join(root, 'output');
  const child = spawn(process.execPath, ['--input-type=module'], {
    cwd: root,
    env: {
      ...process.env,
      CI_OS: '["ubuntu-24.04","windows-2025"]',
      CI_NODE_VERSION: '24',
      CI_GITHUB_TOKEN: FAKE_TOKEN,
      CI_BEFORE: BEFORE,
      GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_RUN_ID: '900',
      GITHUB_SHA: PUSHED,
      GITHUB_OUTPUT: outputFile,
      ...env,
    },
  });
  let out = '';
  child.stdout.on('data', (chunk) => { out += String(chunk); });
  child.stderr.on('data', (chunk) => { out += String(chunk); });
  child.stdin.end(script);
  const code = await new Promise<number | null>((resolve) => { child.on('close', resolve); });
  return { code, out, output: existsSync(outputFile) ? readFileSync(outputFile, 'utf8') : '', requests, authorizations };
}

function assertRunsSuite(d: Decision, reason: string, label: string): void {
  assert.deepEqual({ code: d.code, out: d.out, output: d.output }, { code: 0, out: `The full suite runs: ${reason}.\n`, output: 'skip=false\n' }, label);
}

interface Context { input: boolean; event: string; cancelled: boolean; skip: string }

/** Evaluates a job's `if` for the operators it uses (&&, !, ==, !=), which mean the same in JavaScript for these values. */
function condition(jobId: string, context: Context): boolean {
  const expression = field(job(jobId), 'if').replace(/^\$\{\{(.*)\}\}$/, '$1')
    .replaceAll('inputs.skip-verified-push', 'input')
    .replaceAll('github.event_name', 'event')
    .replaceAll('cancelled()', 'cancelled')
    .replaceAll('needs.decide.outputs.skip', 'skip');
  return Boolean(new Function('input', 'event', 'cancelled', 'skip', `return ${expression};`)(
    context.input, context.event, context.cancelled, context.skip,
  ));
}

test('the decision job runs only for a push of a caller that sets the input, which is false by default', () => {
  const inputs = mapAt(mapAt(mapAt(workflow(), 'on'), 'workflow_call'), 'inputs');
  const { type, default: value } = mapAt(inputs, 'skip-verified-push');
  assert.deepEqual({ type, value }, { type: 'boolean', value: 'false' });
  const at = (input: boolean, event: string): boolean => condition('decide', { input, event, cancelled: false, skip: '' });
  assert.equal(at(true, 'push'), true);
  assert.equal(at(false, 'push'), false);
  for (const event of ['pull_request', 'schedule', 'workflow_dispatch']) assert.equal(at(true, event), false, event);
});

test('the suite runs unless the decision is to skip or the run is cancelled', () => {
  assert.equal(job('verify')['needs'], 'decide');
  const at = (skip: string, cancelled = false): boolean => condition('verify', { input: true, event: 'push', cancelled, skip });
  assert.equal(at('true'), false);
  assert.equal(at('false'), true);
  assert.equal(at(''), true, 'a skipped or failed decision job has no output');
  assert.equal(at('', true), false, 'a cancelled run');
  // Without a status function, GitHub adds success(), which is false after a skipped or failed decision job.
  assert.match(field(job('verify'), 'if'), /!cancelled\(\)/);
});

test('permissions: the suite keeps contents: read, and nothing asks for more than a caller already grants', () => {
  assert.deepEqual(job('verify')['permissions'], { contents: 'read' });
  // Both would limit or break the decision job: a workflow-level block caps it at contents: read, and a job-level one makes
  // every caller that grants less fail at startup, even when the job would be skipped.
  assert.equal(workflow()['permissions'], undefined);
  assert.equal(job('decide')['permissions'], undefined);
});

test('the decision job runs no repository code, on the Linux runner, with values passed through env', () => {
  const decision = job('decide');
  assert.equal(decision['runs-on'], `\${{ fromJSON(vars.CI_RUNNERS == 'self-hosted' && inputs.self-hosted-linux || '["ubuntu-latest"]') }}`);
  assert.equal(decision['timeout-minutes'], '5');
  assert.deepEqual(decision['outputs'], { skip: '${{ steps.decide.outputs.skip }}' });
  assert.deepEqual(steps('decide').map((s) => s['name'] ?? String(s['uses']).split('@')[0]), ['actions/setup-node', DECIDE]);
  const s = step(DECIDE, 'decide');
  assert.equal(s['id'], 'decide');
  assert.ok(!field(s, 'run').includes('${{'), 'the decision script interpolates an expression');
  assert.deepEqual(envOf(s), {
    CI_OS: '${{ inputs.os }}', CI_NODE_VERSION: '${{ inputs.node-version }}', CI_GITHUB_TOKEN: '${{ github.token }}',
    CI_BEFORE: '${{ github.event.before }}',
  });
  // The names the decision looks for are the names the suite gives its jobs.
  assert.equal(job('verify')['name'], 'Node ${{ inputs.node-version }} / ${{ matrix.os }}');
});

test('decision: a push that its pull request already verified on every image skips the suite', async (t) => {
  const d = await decide(t, api());
  assert.deepEqual({ code: d.code, out: d.out, output: d.output }, {
    code: 0,
    out: 'The suite is skipped: run 801 of pull request 12 passed on ubuntu-24.04, windows-2025 with the same content.\n',
    output: 'skip=true\n',
  });
  assert.deepEqual([...d.authorizations], [`Bearer ${FAKE_TOKEN}`]);
  assert.deepEqual(d.requests.sort(), Object.keys(api()).map((path) => `GET ${path}`).sort());
});

test('decision: each condition that does not hold runs the suite and logs why', async (t) => {
  const notMerge = `${PUSHED} is not the merge commit of a merged pull request`;
  const cases: [string, Api, string][] = [
    ['no pull request', { [PULLS]: { body: [] } }, notMerge],
    ['a commit of a pull request, not its merge', { [PULLS]: { body: [pull({ merge_commit_sha: 'd'.repeat(40) })] } }, notMerge],
    ['a pull request that is not merged', { [PULLS]: { body: [pull({ merged_at: null })] } }, notMerge],
    ['another tree', { [HEAD_COMMIT]: { body: { tree: { sha: 'e'.repeat(40) } } } },
      'the pushed content differs from the head commit of pull request 12'],
    ['no run', { [RUNS]: { body: { workflow_runs: [] } } }, 'this workflow has no pull_request run for the head commit of pull request 12'],
    ['the latest run failed, an earlier one passed', { [RUNS]: { body: { workflow_runs: [run(), run({ id: 802, run_number: 42, conclusion: 'failure' })] } } },
      'the latest pull_request run of the head commit, 802, ended with failure'],
    ['the latest run has not ended', { [RUNS]: { body: { workflow_runs: [run({ status: 'in_progress', conclusion: null })] } } },
      'the latest pull_request run of the head commit, 801, is in_progress'],
    ['an Ubuntu-only run', { [JOBS]: { body: { jobs: [UBUNTU] } } }, 'run 801 has no successful job for windows-2025'],
    ['a Windows job that did not succeed', { [JOBS]: { body: { jobs: [UBUNTU, { ...WINDOWS, conclusion: 'skipped' }] } } },
      'run 801 has no successful job for windows-2025'],
    ['a job of another Node version', { [JOBS]: { body: { jobs: [UBUNTU, success('tests / Node 22 / windows-2025')] } } },
      'run 801 has no successful job for windows-2025'],
  ];
  for (const [label, over, reason] of cases) assertRunsSuite(await decide(t, api(over)), reason, label);
});

test('decision: a change of main that was tested and then reverted before the merge runs the suite', async (t) => {
  // main gained X, the pull request run passed on head + X, X was reverted on main, the pull request was merged. The pushed tree
  // equals the head tree, but no run tested it: main's commit before the push (the revert) is not in the head commit.
  const outdated = `the head commit of pull request 12 does not contain ${BEFORE}, the branch's commit before the push`;
  assertRunsSuite(await decide(t, api({ [COMPARE]: { body: { status: 'diverged', ahead_by: 2 } } })), outdated, 'reverted');

  const failed = 'the decision could not be made';
  assertRunsSuite(await decide(t, api({ [COMPARE]: { status: 500, body: {} } })), `${failed} (GET ${COMPARE} answered HTTP 500)`, 'error');
  assertRunsSuite(await decide(t, api({ [COMPARE]: { body: {} } })), `${failed} (GET ${COMPARE} has no ahead_by in the answer)`, 'no count');
  for (const before of ['', '0'.repeat(40)]) {
    assertRunsSuite(await decide(t, api(), { CI_BEFORE: before }), 'the push has no previous commit to compare with', `before "${before}"`);
  }
});

test('decision: two jobs of the pull request run for the same image run the suite, whatever their state', async (t) => {
  for (const conclusion of ['success', 'failure', 'skipped', null]) {
    const jobs = [UBUNTU, WINDOWS, { name: 'other / Node 24 / windows-2025', conclusion }];
    assertRunsSuite(await decide(t, api({ [JOBS]: { body: { jobs } } })),
      'run 801 has 2 jobs named Node 24 / windows-2025, and only one can be this one', String(conclusion));
  }
});

test('decision: a line break in a value cannot start a log line', async (t) => {
  const d = await decide(t, api(), { CI_OS: JSON.stringify(['ubuntu-24.04', 'x\r\n::error::injected\ny']) });
  assertRunsSuite(d, 'run 801 has no successful job for x ::error::injected y', 'line breaks');
});

test('decision: a run of another commit or event in the answer is not trusted', async (t) => {
  for (const over of [{ head_sha: PUSHED }, { event: 'push' }]) {
    assertRunsSuite(await decide(t, api({ [RUNS]: { body: { workflow_runs: [run(over)] } } })),
      'the decision could not be made (run 801 is not a pull_request run of the head commit)', JSON.stringify(over));
  }
});

test('decision: an API error, a missing permission or an unexpected answer runs the suite and logs why', async (t) => {
  const denied = { status: 403, body: { message: 'Resource not accessible by integration' } };
  const failed = 'the decision could not be made';
  assertRunsSuite(await decide(t, api({ [PULLS]: { status: 500, body: {} } })), `${failed} (GET ${PULLS} answered HTTP 500)`, 'server error');
  for (const path of [PULLS, RUNS, JOBS]) {
    assertRunsSuite(await decide(t, api({ [path]: denied })), `${failed} (GET ${path} answered HTTP 403: ${GRANT})`, path);
  }
  // Two answers without a tree must not count as equal trees.
  const noTree = { body: {} };
  assertRunsSuite(await decide(t, api({ [PUSHED_COMMIT]: noTree, [HEAD_COMMIT]: noTree })), `${failed} (commit ${PUSHED} has no tree in the answer)`, 'no tree');
  assertRunsSuite(await decide(t, api(), { CI_OS: '[]' }), `${failed} (os is not a list of images)`, 'no images');

  for (const [label, over, env] of [
    ['not a list', { [PULLS]: { body: {} } }, {}],
    ['not JSON', { [PULLS]: { body: '<html>' } }, {}],
    ['no connection', {}, { GITHUB_API_URL: 'http://127.0.0.1:1' }],
  ] satisfies [string, Api, Record<string, string>][]) {
    const d = await decide(t, api(over), env);
    assert.equal(d.code, 0, label);
    assert.equal(d.output, 'skip=false\n', label);
    assert.match(d.out, /^The full suite runs: the decision could not be made \(.+\)\.\n$/, label);
    assert.ok(!d.out.includes(FAKE_TOKEN), label);
  }
});
