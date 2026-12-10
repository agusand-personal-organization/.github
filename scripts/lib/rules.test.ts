import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRepo, exitCodeFor, type RepoInput, type RepoReport, type RuleResult } from './rules.ts';
import { CI, ORG, OWN_WORKFLOW, POSIX_PACKAGE, SHARED_CALLER } from './fixtures.ts';

function repo(overrides: Partial<RepoInput> = {}): RepoInput {
  return {
    name: 'sample',
    visibility: 'private',
    empty: false,
    workflows: [{ path: CI, content: OWN_WORKFLOW }],
    gitattributes: '# Keep LF.\n* text=auto eol=lf\n*.png binary\n',
    packageJson: POSIX_PACKAGE,
    ciRunners: 'self-hosted',
    ...overrides,
  };
}

function ruleOf(report: RepoReport, id: number): RuleResult {
  const found = report.rules.find((r) => r.id === id);
  assert.ok(found, `rule ${id} missing from report`);
  return found;
}

function assertOk(report: RepoReport, ids: readonly number[]): void {
  for (const id of ids) {
    const r = ruleOf(report, id);
    assert.equal(r.status, 'ok', `rule ${id}: ${r.points.join('; ')}`);
  }
}

function assertDeviation(input: RepoInput, id: number, point: string): void {
  const report = evaluateRepo(ORG, input);
  const r = ruleOf(report, id);
  assert.equal(r.status, 'deviation', `rule ${id} should deviate`);
  assert.ok(r.points.includes(point), `rule ${id} points ${JSON.stringify(r.points)} lack ${JSON.stringify(point)}`);
  assert.equal(report.compliant, false);
}

function own(transform: (yaml: string) => string): RepoInput {
  const content = transform(OWN_WORKFLOW);
  assert.notEqual(content, OWN_WORKFLOW, 'fixture transform did not change the workflow');
  return repo({ workflows: [{ path: CI, content }] });
}

function shared(transform: (yaml: string) => string): RepoInput {
  const content = transform(SHARED_CALLER);
  assert.notEqual(content, SHARED_CALLER, 'fixture transform did not change the workflow');
  return repo({ workflows: [{ path: CI, content }] });
}

test('a conforming caller of the shared workflow passes every checkable rule', () => {
  const report = evaluateRepo(ORG, repo({ workflows: [{ path: CI, content: SHARED_CALLER }] }));
  assertOk(report, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(ruleOf(report, 9).status, 'manual');
  assert.equal(ruleOf(report, 10).status, 'manual');
  assert.equal(report.compliant, true);
});

test('a conforming own workflow passes every checkable rule', () => {
  const report = evaluateRepo(ORG, repo());
  assertOk(report, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(report.compliant, true);
});

test('rule 1 deviations name the job and the missing piece', () => {
  assertDeviation(own((y) => y.replace('os: [ubuntu-latest, windows-latest]', 'os: [ubuntu-latest]')), 1,
    `${CI} jobs.verify: strategy.matrix.os has no windows-* image`);
  assertDeviation(own((y) => y.replace('node-version: 24', 'node-version: 22')), 1,
    `${CI} jobs.verify: actions/setup-node node-version is 22, expected 24`);
  assertDeviation(own((y) => y.replace('fail-fast: false', 'fail-fast: true')), 1,
    `${CI} jobs.verify: strategy.fail-fast is not false`);
  assertDeviation(shared((y) => y.replace('    with:\n', '    with:\n      os: \'["ubuntu-latest"]\'\n')), 1,
    `${CI} jobs.verify: with.os has no windows-* image`);
});

test('rule 2 deviations: runs-on expression, labels and the repository variable', () => {
  assertDeviation(own((y) => y.replace(/runs-on: .*\n/, 'runs-on: ${{ matrix.os }}\n')), 2,
    `${CI} jobs.verify: runs-on does not use vars.CI_RUNNERS`);
  assertDeviation(own((y) => y.replace(`          - os: windows-latest\n            selfHosted: '["self-hosted","Windows","X64"]'\n`, '')), 2,
    `${CI} jobs.verify: strategy.matrix.include has no selfHosted labels for windows-latest`);
  assertDeviation(repo({ ciRunners: null }), 2, 'repository variable CI_RUNNERS is not set');
  assertDeviation(repo({ visibility: 'public' }), 2,
    'public repository with CI_RUNNERS=self-hosted: fork pull requests can reach self-hosted runners unless the runner group excludes them');
  assertOk(evaluateRepo(ORG, repo({ visibility: 'public', ciRunners: null })), [2]);
});

test('rule 3 deviations: missing block, other group, other cancel-in-progress', () => {
  assertDeviation(own((y) => y.replace(/concurrency:\n.*\n.*\n/, '')), 3, `${CI}: no workflow-level concurrency`);
  assertDeviation(own((y) => y.replace(/  group: .*\n/, '  group: ci-${{ github.ref }}\n')), 3,
    `${CI}: concurrency.group is "ci-\${{ github.ref }}", expected "\${{ github.workflow }}-\${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id }}"`);
  assertDeviation(own((y) => y.replace(/  cancel-in-progress: .*\n/, '  cancel-in-progress: true\n')), 3,
    `${CI}: concurrency.cancel-in-progress is "true", expected "\${{ github.event_name == 'pull_request' }}"`);
});

test('rule 4 deviations: missing timeout and an unjustified value above 30', () => {
  assertDeviation(own((y) => y.replace('    timeout-minutes: 30\n', '')), 4, `${CI} jobs.verify: no timeout-minutes`);
  assertDeviation(own((y) => y.replace('timeout-minutes: 30', 'timeout-minutes: 45')), 4,
    `${CI} jobs.verify: timeout-minutes 45 is above 30 without a comment giving the measured duration`);
  const justified = own((y) => y.replace('    # A hung step must not hold the runner for hours.\n    timeout-minutes: 30',
    '    # Measured: 38 minutes on Windows.\n    timeout-minutes: 45'));
  assertOk(evaluateRepo(ORG, justified), [4]);
  assertDeviation(shared((y) => y.replace('    with:\n', '    with:\n      timeout-minutes: 60\n')), 4,
    `${CI} jobs.verify: with.timeout-minutes 60 is above 30 without a comment giving the measured duration`);
});

test('rule 5 deviations: push on other branches, missing pull_request', () => {
  assertDeviation(own((y) => y.replace('branches: [main]', 'branches: [main, dev]')), 5,
    `${CI}: on.push.branches is [main, dev], expected [main]`);
  assertDeviation(own((y) => y.replace('  push:\n    branches: [main]\n', '  push:\n')), 5,
    `${CI}: on.push has no branches filter, expected branches: [main]`);
  assertDeviation(own((y) => y.replace('  pull_request:\n', '')), 5, `${CI}: on has no pull_request trigger`);
});

test('rule 6 deviations: npm cache and package-manager-cache on self-hosted runners', () => {
  assertDeviation(own((y) => y.replace(/cache: \$\{\{ vars.*'' \}\}/, 'cache: npm')), 6,
    `${CI} jobs.verify: actions/setup-node cache is not disabled when CI_RUNNERS is self-hosted`);
  const withPackageManager = repo({
    workflows: [{ path: CI, content: OWN_WORKFLOW.replace(/\n {10}package-manager-cache: .*/, '') }],
    packageJson: JSON.stringify({ packageManager: 'npm@11.0.0', scripts: { test: 'node --test' } }),
  });
  assertDeviation(withPackageManager, 6,
    `${CI} jobs.verify: actions/setup-node package-manager-cache is not disabled when CI_RUNNERS is self-hosted (package.json declares packageManager)`);
});

test('rule 7 deviations: missing file and wrong first rule', () => {
  assertDeviation(repo({ gitattributes: null }), 7, '.gitattributes: missing');
  assertDeviation(repo({ gitattributes: '* text=auto\n' }), 7,
    '.gitattributes: first rule is "* text=auto", expected "* text=auto eol=lf"');
});

test('rule 8: POSIX package scripts need NPM_CONFIG_SCRIPT_SHELL bash', () => {
  const noEnv = (y: string): string => y.replace(/    env:\n.*\n.*\n/, '');
  assertDeviation(own(noEnv), 8,
    `${CI} jobs.verify: NPM_CONFIG_SCRIPT_SHELL is not bash (package.json script "test" uses POSIX shell syntax)`);
  const plain = repo({ workflows: [{ path: CI, content: noEnv(OWN_WORKFLOW) }], packageJson: JSON.stringify({ scripts: { test: 'node --test' } }) });
  assertOk(evaluateRepo(ORG, plain), [8]);
  assert.equal(ruleOf(evaluateRepo(ORG, repo({ packageJson: null })), 8).status, 'n/a');
});

test('repositories without CI: rules are not applicable unless there are tests', () => {
  const dataOnly = evaluateRepo(ORG, repo({ workflows: [], packageJson: null, ciRunners: null }));
  for (const id of [1, 2, 3, 4, 5, 6, 8]) assert.equal(ruleOf(dataOnly, id).status, 'n/a', `rule ${id}`);
  assertOk(dataOnly, [7]);
  assert.equal(dataOnly.compliant, true);
  assertDeviation(repo({ workflows: [], ciRunners: null }), 1,
    'no CI workflow (push or pull_request) in .github/workflows, but package.json defines a "test" script');
  const calledOnly = 'on:\n  workflow_call:\njobs:\n  x:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: true\n';
  const library = evaluateRepo(ORG, repo({ workflows: [{ path: '.github/workflows/lib.yml', content: calledOnly }], packageJson: null }));
  assert.equal(ruleOf(library, 1).status, 'n/a');
  assertOk(library, [4, 7]);
});

test('exitCodeFor maps reports to 0 (all comply) or 1 (any deviation)', () => {
  const okReport = evaluateRepo(ORG, repo());
  const badReport = evaluateRepo(ORG, repo({ gitattributes: null }));
  assert.equal(exitCodeFor([okReport]), 0);
  assert.equal(exitCodeFor([okReport, badReport]), 1);
  assert.equal(exitCodeFor([]), 0);
});
