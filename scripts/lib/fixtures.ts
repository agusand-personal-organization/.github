// Workflow and package.json fixtures shared by the rule tests and the run() tests.

export const ORG = 'example-org';
export const CI = '.github/workflows/ci.yml';

export const HEADER = `name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

# A new push to a pull request cancels that pull request's run still in progress; every other run (main, schedule, manual) is independent.
concurrency:
  group: \${{ github.workflow }}-\${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
`;

export const SHARED_CALLER = `${HEADER}
jobs:
  verify:
    uses: ${ORG}/.github/.github/workflows/node-ci.yml@main
    with:
      run: |
        npm run typecheck
        npm test
`;

export const OWN_JOB = `jobs:
  verify:
    name: Node 24 / \${{ matrix.os }}
    # Self-hosted runners when the CI_RUNNERS repository variable is 'self-hosted'; GitHub-hosted otherwise.
    runs-on: \${{ fromJSON(vars.CI_RUNNERS == 'self-hosted' && matrix.selfHosted || format('["{0}"]', matrix.os)) }}
    env:
      # npm runs package scripts through cmd.exe on Windows.
      NPM_CONFIG_SCRIPT_SHELL: bash
    # A hung step must not hold the runner for hours.
    timeout-minutes: 30
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, windows-latest]
        include:
          - os: ubuntu-latest
            selfHosted: '["self-hosted","Linux","X64"]'
          - os: windows-latest
            selfHosted: '["self-hosted","Windows","X64"]'
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          # Self-hosted runners keep ~/.npm between runs.
          cache: \${{ vars.CI_RUNNERS != 'self-hosted' && 'npm' || '' }}
          package-manager-cache: \${{ vars.CI_RUNNERS != 'self-hosted' }}
      - run: npm ci
      - name: Test
        run: npm test
`;

export const OWN_WORKFLOW = `${HEADER}
${OWN_JOB}`;

export const POSIX_PACKAGE = JSON.stringify({ name: 'x', scripts: { test: 'rm -rf dist && node --test' } });
