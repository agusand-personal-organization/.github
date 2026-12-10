import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml } from './yaml.ts';

test('parseYaml reads block and flow collections, quoted scalars and key comments', () => {
  const parsed = parseYaml('a:\n  # why\n  b: [x, \'y z\']\n  c:\n    - k: v\n      m: "n"\n    - plain\non: [push, pull_request]\n');
  assert.deepEqual(parsed.value, { a: { b: ['x', 'y z'], c: [{ k: 'v', m: 'n' }, 'plain'] }, on: ['push', 'pull_request'] });
  assert.equal(parsed.comments.get('a.b'), 'why');
});

const NODE_CI_LIKE = `# Reusable Node CI.
name: Node CI

on:
  workflow_call:
    inputs:
      os:
        description: JSON array of GitHub-hosted runner images; one job per entry.
        type: string
        default: '["ubuntu-latest","windows-latest"]'
      run:
        description: Verification commands (multi-line allowed), run with bash after the install.
        type: string
        required: true
      timeout-minutes:
        type: number
        default: 30

permissions:
  contents: read

jobs:
  verify:
    name: Node \${{ inputs.node-version }} / \${{ matrix.os }}
    # vars resolves to the caller repository's variables.
    runs-on: \${{ fromJSON(vars.CI_RUNNERS == 'self-hosted' && (startsWith(matrix.os, 'windows') && inputs.self-hosted-windows || inputs.self-hosted-linux) || format('["{0}"]', matrix.os)) }}
    env:
      NPM_CONFIG_SCRIPT_SHELL: bash
    timeout-minutes: \${{ inputs.timeout-minutes }}
    strategy:
      fail-fast: false
      matrix:
        os: \${{ fromJSON(inputs.os) }}
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - name: Verify
        shell: bash
        env:
          CI_RUN: \${{ inputs.run }}
        run: |
          set -e
          eval "$CI_RUN"
`;

test('parseYaml reads a node-ci.yml-like reusable workflow', () => {
  const { value, comments } = parseYaml(NODE_CI_LIKE);
  assert.deepEqual(value, {
    name: 'Node CI',
    on: {
      workflow_call: {
        inputs: {
          os: { description: 'JSON array of GitHub-hosted runner images; one job per entry.', type: 'string', default: '["ubuntu-latest","windows-latest"]' },
          run: { description: 'Verification commands (multi-line allowed), run with bash after the install.', type: 'string', required: 'true' },
          'timeout-minutes': { type: 'number', default: '30' },
        },
      },
    },
    permissions: { contents: 'read' },
    jobs: {
      verify: {
        name: 'Node ${{ inputs.node-version }} / ${{ matrix.os }}',
        'runs-on': "${{ fromJSON(vars.CI_RUNNERS == 'self-hosted' && (startsWith(matrix.os, 'windows') && inputs.self-hosted-windows || inputs.self-hosted-linux) || format('[\"{0}\"]', matrix.os)) }}",
        env: { NPM_CONFIG_SCRIPT_SHELL: 'bash' },
        'timeout-minutes': '${{ inputs.timeout-minutes }}',
        strategy: { 'fail-fast': 'false', matrix: { os: '${{ fromJSON(inputs.os) }}' } },
        steps: [
          { uses: 'actions/checkout@v7', with: { 'persist-credentials': 'false' } },
          { name: 'Verify', shell: 'bash', env: { CI_RUN: '${{ inputs.run }}' }, run: 'set -e\neval "$CI_RUN"' },
        ],
      },
    },
  });
  assert.equal(comments.get('name'), 'Reusable Node CI.');
  assert.equal(comments.get('jobs.verify.runs-on'), "vars resolves to the caller repository's variables.");
});

test('parseYaml rejects unexpected indentation with the line number', () => {
  assert.throws(() => parseYaml('a:\n  b: 1\n c: 2\n'), /line 3: unexpected indentation/);
});
