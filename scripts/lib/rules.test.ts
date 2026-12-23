import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRepo, exitCodeFor, formatJson, formatTable, type RepoInput, type RepoReport, type RuleResult } from './rules.ts';
import { CI, HEADER, ORG, OWN_JOB, OWN_WORKFLOW, POSIX_PACKAGE, SHARED_CALLER } from './fixtures.ts';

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

test('check-standard parses a shared-workflow caller with if, path, setup, private-dependencies, secrets and pinned images and finds rules 1-8 ok', () => {
  const sha = 'afcff1ef289a825a6f3df5b7df1117f37ca9331f';
  const content = `${HEADER}
jobs:
  tests:
    # Never grant private dependency access to fork pull requests.
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    uses: ${ORG}/.github/.github/workflows/node-ci.yml@main
    with:
      os: '["ubuntu-24.04","windows-2025"]'
      timeout-minutes: 15
      path: harness
      private-dependencies: |
        [
          {"repository": "${ORG}/dependency-a", "ref": "${sha}", "path": "private-dependencies/dependency-a"},
          {"repository": "${ORG}/dependency-b", "ref": "${sha}", "path": "private-dependencies/dependency-b"}
        ]
      setup: |
        node scripts/ci-git-config.mts
        node --input-type=module <<'NODE'
        appendFileSync(process.env.GITHUB_ENV, \`ENTRY=\${entry}\\n\`);
        NODE
      install: GIT_ALLOW_PROTOCOL=file npm ci --no-audit --no-fund
      run: |
        npm run typecheck
        node scripts/check.mts "$ENTRY"
        npm test
    secrets:
      checkout-token: \${{ secrets.CI_DEPENDENCIES_TOKEN }}
`;
  const report = evaluateRepo(ORG, repo({ workflows: [{ path: CI, content }] }));
  assertOk(report, [1, 2, 3, 4, 5, 6, 7, 8]);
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

/** A shared-workflow caller whose os input is chosen by an expression. */
function withOs(expression: string): RepoInput {
  return shared((y) => y.replace('    with:\n', `    with:\n      os: ${expression}\n`));
}

const BY_BASE = "(github.event_name != 'pull_request' || github.base_ref == 'main')";
const BOTH = '["ubuntu-24.04","windows-2025"]';
const UBUNTU_ONLY = '["ubuntu-24.04"]';

test('rule 1 accepts Ubuntu only for pull requests whose base is not main, with skip-verified-push and its permissions', () => {
  const input = withOs(`\${{ ${BY_BASE} && '${BOTH}' || '${UBUNTU_ONLY}' }}\n      skip-verified-push: true`);
  const workflows = input.workflows.map((w) => ({ ...w, content: w.content.replace('  contents: read\n', '  contents: read\n  actions: read\n  pull-requests: read\n') }));
  const report = evaluateRepo(ORG, { ...input, workflows });
  assertOk(report, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(report.compliant, true);
});

test('rule 1 deviations: an os expression that can leave Windows or Ubuntu out where the standard needs it', () => {
  const at = `${CI} jobs.verify: with.os`;
  assertDeviation(withOs(`\${{ ${BY_BASE} && '${UBUNTU_ONLY}' || '${UBUNTU_ONLY}' }}`), 1, `${at} for main has no windows-* image`);
  assertDeviation(withOs(`\${{ ${BY_BASE} && '${UBUNTU_ONLY}' || '${BOTH}' }}`), 1, `${at} for main has no windows-* image`);
  assertDeviation(withOs(`\${{ ${BY_BASE} && '${BOTH}' || '["windows-2025"]' }}`), 1, `${at} for other bases has no ubuntu-* image`);
  const other = `${at} is neither a JSON array of images nor the standard expression by pull request base`;
  for (const condition of ["github.base_ref == 'main'", "(github.event_name != 'pull_request' || github.base_ref == 'release')", 'false']) {
    assertDeviation(withOs(`\${{ ${condition} && '${BOTH}' || '${UBUNTU_ONLY}' }}`), 1, other);
  }
  assertDeviation(withOs(`\${{ ${BY_BASE} && '${BOTH}' || '${UBUNTU_ONLY}' || '${BOTH}' }}`), 1, other);
  assertDeviation(withOs(`\${{ ${BY_BASE} && '[ubuntu]' || '${UBUNTU_ONLY}' }}`), 1, other);
});

test('rule 1 allows spaces in the os expression between tokens only', () => {
  const spaced = `\${{(  github.event_name!='pull_request'||github.base_ref  ==  'main' )&&'[ "ubuntu-24.04" , "windows-2025" ]'||'[ "ubuntu-24.04" ]'}}`;
  assertOk(evaluateRepo(ORG, withOs(spaced)), [1]);
  const standard = `\${{ ${BY_BASE} && '${BOTH}' || '${UBUNTU_ONLY}' }}`;
  for (const [token, broken] of [["'main'", "'ma in'"], ["'pull_request'", "'pull_ request'"], ['windows-2025', 'windows -2025'], ['windows-2025', 'windows- 2025'],
    ['github.base_ref', 'github.base _ref']] as const) {
    assertDeviation(withOs(standard.replace(token, broken)), 1,
      `${CI} jobs.verify: with.os is neither a JSON array of images nor the standard expression by pull request base`);
  }
});

test('rule 1 deviation: skip-verified-push without fewer images for pull requests to other bases', () => {
  const point = `${CI} jobs.verify: with.skip-verified-push needs the standard os expression by pull request base, with an image that only main gets`;
  const skip = (os: string): RepoInput => withOs(`${os}\n      skip-verified-push: true`);
  assertDeviation(shared((y) => y.replace('    with:\n', '    with:\n      skip-verified-push: true\n')), 1, point);
  assertDeviation(skip(`'${BOTH}'`), 1, point);
  assertDeviation(skip(`\${{ ${BY_BASE} && '${BOTH}' || '${BOTH}' }}`), 1, point);
  assertOk(evaluateRepo(ORG, withOs(`'${BOTH}'\n      skip-verified-push: false`)), [1]);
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

// A manual stress workflow: dispatched by hand or by pushes to a stress branch, never cancelled, long timeout. It deviates from
// rules 3, 4 and 5 and complies with the job rules 1, 2, 6 and 8.
const STRESS = '.github/workflows/stress.yml';
const REASON = 'manual Windows stress run, never cancelled; measured 95 minutes';
const STRESS_BODY = `name: Stress

on:
  workflow_dispatch:
  push:
    branches: [stress]

permissions:
  contents: read

${OWN_JOB.replace('timeout-minutes: 30', 'timeout-minutes: 120')}`;
const STRESS_POINTS: ReadonlyArray<[number, string]> = [
  [3, `${STRESS}: no workflow-level concurrency`],
  [4, `${STRESS} jobs.verify: timeout-minutes 120 is above 30 without a comment giving the measured duration`],
  [5, `${STRESS}: on has no pull_request trigger`],
  [5, `${STRESS}: on.push.branches is [stress], expected [main]`],
];

function withStress(marker: string, ci: string = OWN_WORKFLOW): RepoInput {
  return repo({ workflows: [{ path: CI, content: ci }, { path: STRESS, content: `${marker}\n${STRESS_BODY}` }] });
}

function invalidMarker(problem: string): string {
  return `${STRESS}: invalid standard-exception marker (${problem}); it excepts nothing`;
}

test('standard-exception marker: listed rules of that file show as exception with the reason', () => {
  const report = evaluateRepo(ORG, withStress(`# standard-exception: 3, 4, 5 -- ${REASON}`));
  for (const id of [3, 4, 5]) {
    const r = ruleOf(report, id);
    assert.equal(r.status, 'exception', `rule ${id}: ${r.points.join('; ')}`);
    assert.deepEqual(r.points, []);
    assert.deepEqual(r.exceptions, STRESS_POINTS.filter(([rule]) => rule === id).map(([, point]) => ({ point, reason: REASON })));
  }
  assertOk(report, [1, 2, 6, 7, 8]);
  assert.equal(report.compliant, true);
  assert.equal(exitCodeFor([report]), 0);

  const table = formatTable(ORG, [report]);
  assert.match(table, /== sample \(private\): complies\n/);
  assert.ok(table.includes(` 3 concurrency cancels PR runs only        exception  ${STRESS}: no workflow-level concurrency [exception: ${REASON}]`), table);
  const json: unknown = JSON.parse(formatJson(ORG, [report]));
  assert.deepEqual(json, { version: 1, org: ORG, repos: [report], summary: { checked: 1, compliant: 1, deviating: 0, deviationsByRule: [] } });
  assert.deepEqual(ruleOf(report, 1).exceptions, []);
});

test('standard-exception marker: one without a reason is a deviation and excepts nothing', () => {
  for (const marker of ['# standard-exception: 3, 4, 5', '# standard-exception: 3, 4, 5 --  ']) {
    const input = withStress(marker);
    for (const [id, point] of STRESS_POINTS) {
      assertDeviation(input, id, point);
      assertDeviation(input, id, invalidMarker('no reason; expected "# standard-exception: <rule ids> -- <reason>"'));
    }
  }
});

test('standard-exception marker: an unknown rule id is a deviation and excepts nothing', () => {
  const input = withStress(`# standard-exception: 3, 4, 5, 12 -- ${REASON}`);
  for (const [id, point] of STRESS_POINTS) {
    assertDeviation(input, id, point);
    assertDeviation(input, id, invalidMarker('unknown rule id 12'));
  }
  // Nothing names a real rule: the marker is reported under every workflow rule.
  const onlyUnknown = withStress(`# standard-exception: x -- ${REASON}`);
  for (const id of [1, 2, 3, 4, 5, 6, 8]) assertDeviation(onlyUnknown, id, invalidMarker('unknown rule id x'));
});

test('standard-exception marker: a repository-wide rule (7, 9, 10) is a deviation and excepts nothing', () => {
  const input = withStress(`# standard-exception: 3, 4, 5, 7, 9 -- ${REASON}`);
  const problem = invalidMarker('rules 7, 9 are repository-wide; only rules 1-6 and 8 can be excepted in a workflow');
  for (const [id, point] of STRESS_POINTS) {
    assertDeviation(input, id, point);
    assertDeviation(input, id, problem);
  }
  assertDeviation(input, 7, problem);
  assertDeviation(input, 9, problem);
});

test('standard-exception marker: an exception does not hide the deviations of other files', () => {
  const ciWithoutConcurrency = OWN_WORKFLOW.replace(/concurrency:\n.*\n.*\n/, '');
  const input = withStress(`# standard-exception: 3, 4, 5 -- ${REASON}`, ciWithoutConcurrency);
  assertDeviation(input, 3, `${CI}: no workflow-level concurrency`);
  const r = ruleOf(evaluateRepo(ORG, input), 3);
  assert.deepEqual(r.points, [`${CI}: no workflow-level concurrency`]);
  assert.deepEqual(r.exceptions, [{ point: `${STRESS}: no workflow-level concurrency`, reason: REASON }]);
  // Only the leading comment block counts, at column 0: an indented marker or one below the first key is not a marker.
  for (const content of [`  # standard-exception: 3, 4, 5 -- ${REASON}\n${STRESS_BODY}`, `${STRESS_BODY}# standard-exception: 3, 4, 5 -- ${REASON}\n`]) {
    const misplaced = repo({ workflows: [{ path: CI, content: OWN_WORKFLOW }, { path: STRESS, content }] });
    for (const [id, point] of STRESS_POINTS) assertDeviation(misplaced, id, point);
  }
});

test('exitCodeFor maps reports to 0 (all comply) or 1 (any deviation)', () => {
  const okReport = evaluateRepo(ORG, repo());
  const badReport = evaluateRepo(ORG, repo({ gitattributes: null }));
  assert.equal(exitCodeFor([okReport]), 0);
  assert.equal(exitCodeFor([okReport, badReport]), 1);
  assert.equal(exitCodeFor([]), 0);
});
