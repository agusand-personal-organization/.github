import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GhCommandError, run } from './check-standard.ts';
import { CI, ORG, OWN_WORKFLOW, POSIX_PACKAGE } from './lib/fixtures.ts';

interface Captured { code: number; out: string; err: string }

async function runWith(argv: readonly string[], gh: (args: readonly string[]) => Promise<string>): Promise<Captured> {
  let out = '';
  let err = '';
  const code = await run(argv, { gh, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } });
  return { code, out, err };
}

function fakeGh(files: Record<string, string | undefined>, variable: string | null): (args: readonly string[]) => Promise<string> {
  return async (args) => {
    const path = args.find((a) => a.startsWith('orgs/') || a.startsWith('repos/'));
    if (path === undefined) throw new Error(`unexpected gh call ${args.join(' ')}`);
    if (path.startsWith('orgs/')) {
      return `${JSON.stringify({ name: 'sample', archived: false, visibility: 'private', default_branch: 'main' })}\n`
        + `${JSON.stringify({ name: 'old', archived: true, visibility: 'private', default_branch: 'main' })}\n`;
    }
    if (path.endsWith('/actions/variables/CI_RUNNERS')) {
      if (variable === null) throw new GhCommandError('gh: Not Found (HTTP 404)', false);
      return JSON.stringify({ name: 'CI_RUNNERS', value: variable });
    }
    const match = /\/contents\/?([^?]*)\?ref=main$/.exec(path);
    if (!match) throw new Error(`unexpected path ${path}`);
    const target = match[1] ?? '';
    if (target === '') return JSON.stringify(Object.keys(files).filter((f) => !f.includes('/')).concat('.github').map((name) => ({ name, type: 'file' })));
    if (target === '.github/workflows') {
      return JSON.stringify(Object.keys(files).filter((f) => f.startsWith('.github/workflows/')).map((p) => ({ name: p.split('/').pop(), path: p, type: 'file' })));
    }
    const content = files[target];
    if (content === undefined) throw new GhCommandError('gh: Not Found (HTTP 404)', false);
    return content;
  };
}

test('run: exit 0 when all comply, 1 on deviation, --json is machine-readable', async () => {
  const files = { [CI]: OWN_WORKFLOW, '.gitattributes': '* text=auto eol=lf\n', 'package.json': POSIX_PACKAGE };
  const good = await runWith(['--org', ORG], fakeGh(files, 'self-hosted'));
  assert.equal(good.code, 0, good.err);
  assert.match(good.out, /1 repositories checked in example-org: 1 comply, 0 deviate/);
  assert.doesNotMatch(good.out, /\bold\b/);

  const bad = await runWith(['--org', ORG, '--json'], fakeGh({ ...files, '.gitattributes': undefined }, null));
  assert.equal(bad.code, 1, bad.err);
  const parsed: unknown = JSON.parse(bad.out);
  assert.ok(typeof parsed === 'object' && parsed !== null && 'summary' in parsed);
  assert.deepEqual(parsed.summary, {
    checked: 1,
    compliant: 0,
    deviating: 1,
    deviationsByRule: [{ id: 2, repos: ['sample'] }, { id: 7, repos: ['sample'] }],
  });
});

test('run: exit 2 with an actionable message on usage and gh errors', async () => {
  const never = async (): Promise<string> => { throw new Error('gh must not be called'); };
  const usage = await runWith(['--bogus'], never);
  assert.equal(usage.code, 2);
  assert.match(usage.err, /unknown argument: --bogus/);
  assert.equal((await runWith(['--org'], never)).code, 2);

  const unauthenticated = await runWith([], async () => {
    throw new GhCommandError('To get started with GitHub CLI, please run:  gh auth login', false);
  });
  assert.equal(unauthenticated.code, 2);
  assert.match(unauthenticated.err, /gh is not authenticated: run gh auth login/);

  const missing = await runWith([], async () => { throw new GhCommandError('', true); });
  assert.equal(missing.code, 2);
  assert.match(missing.err, /gh CLI not found/);

  const noOrg = await runWith(['--org', 'nope'], async () => { throw new GhCommandError('gh: Not Found (HTTP 404)', false); });
  assert.equal(noOrg.code, 2);
  assert.match(noOrg.err, /organization "nope" not found/);
});
