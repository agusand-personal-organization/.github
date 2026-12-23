# .github

Shared CI workflow and repository standard of `agusand-personal-organization`.

- [`.github/workflows/node-ci.yml`](.github/workflows/node-ci.yml): a reusable workflow that runs a Node project's checks on Ubuntu and
  Windows and picks GitHub-hosted or self-hosted runners from the caller's `CI_RUNNERS` variable; it can also check out private
  dependencies of the caller's organization with a caller-supplied token.
- [`docs/repository-standard.md`](docs/repository-standard.md): the ten rules every repository follows, with reasons, snippets and a
  compliance checklist.

## Use the shared workflow

`.github/workflows/ci.yml` in the calling repository:

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

# A new push to a pull request cancels that pull request's run still in progress; every other run (main, schedule, manual) is independent.
concurrency:
  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  verify:
    uses: agusand-personal-organization/.github/.github/workflows/node-ci.yml@main
    with:
      run: |
        npm run typecheck
        npm run lint
        npm test
```

Triggers (rule 5) and `concurrency` (rule 3) stay in the caller because they belong to the caller's run. Do not add a `concurrency`
block that reuses `${{ github.workflow }}` inside a called workflow: a called workflow sees its caller's name there, so the two
groups would collide and cancel each other.

Add `.gitattributes` with `* text=auto eol=lf` (rule 7); a workflow cannot do that for the repository.

## Check compliance

```bash
node scripts/check-standard.ts [--org NAME] [--json]   # Node 24, default org agusand-personal-organization
node --test "scripts/**/*.test.ts"                     # the command's tests, no network (quoted: Node expands the glob)
```

A local command, never a workflow of this repository. It uses your own `gh` authentication (`gh auth login`) to read every
non-archived repository of the organization (its workflows, `.gitattributes`, `package.json` and the `CI_RUNNERS` variable) and prints,
per repository and rule of the [standard](docs/repository-standard.md), `ok`, `deviation` with the file and the exact point,
`exception`, `n/a` (for example no CI workflow and no tests) or `manual` (rules 9 and 10).

A workflow file excepted from some of rules 1-6 and 8 carries an
[exception marker](docs/repository-standard.md#exception-marker) in its first lines:

```yaml
# standard-exception: 3, 4, 5 -- Manual stress run: started by hand or by a push to the stress branch, never cancelled; measured 95 minutes.
```

Its points for the listed rules show as `exception` with the reason, and a repository whose only findings are exceptions complies.
The marker covers only that file and those rules; a marker without a reason, with an unknown rule id or with rule 7, 9 or 10 excepts
nothing and is a deviation itself. Any other exception written next to a deviation still shows as a deviation; judge it by its comment.

`--json` prints the same report in a stable machine-readable form (`version: 1`; each rule also lists `exceptions`, as
`{ point, reason }`). Exit code: 0 when every repository complies, 1 when any deviates, 2 on a usage or `gh` error.

**The report names private repositories: do not paste its output publicly (issues, pull requests, gists) and never commit it.**

## Inputs

| Input | Type | Default | Meaning |
|-------|------|---------|---------|
| `run` | string | required | Verification commands, one per line, run with bash after the install. The first failing command fails the job. |
| `node-version` | string | `'24'` | Node.js version for `actions/setup-node`. |
| `os` | string (JSON array) | `'["ubuntu-latest","windows-latest"]'` | GitHub-hosted images; one job per entry, `fail-fast: false`. |
| `install` | string | `npm ci` | Install command, run with bash. |
| `timeout-minutes` | number | `30` | Job timeout. More than 30 needs a comment in the caller with the measured duration that justifies it. |
| `self-hosted-linux` | string (JSON array) | `'["self-hosted","Linux","X64"]'` | Runner labels for `os` entries that do not start with `windows`, used when `CI_RUNNERS` is `self-hosted`. |
| `self-hosted-windows` | string (JSON array) | `'["self-hosted","Windows","X64"]'` | Runner labels for `os` entries that start with `windows`, used when `CI_RUNNERS` is `self-hosted`. |
| `path` | string | `''` (workspace root) | Directory under the workspace where the caller repository is checked out; `setup`, `install` and `run` execute there and the npm cache reads its `package-lock.json`. |
| `fetch-depth` | number | `1` | Commits of the caller repository that `actions/checkout` fetches; `2` lets a pull request compare its merge commit with its base without a token, `0` fetches the full history. |
| `skip-verified-push` | boolean | `false` | On a push, skip the suite when the merged pull request already passed it with the same content; see [Skip a verified push](#skip-a-verified-push). |
| `private-dependencies` | string (JSON array) | `'[]'` | Private repositories to check out before `setup`; see [Private dependencies](#private-dependencies). |
| `setup` | string | `''` (step skipped) | Commands run with bash in their own step before `install`, so values appended to `$GITHUB_ENV` reach `install` and `run`. |

| Secret | Required | Meaning |
|--------|----------|---------|
| `checkout-token` | no | Contents:read token for the repositories in `private-dependencies`; required when that list is not empty. |

The defaults keep the workflow's behaviour for callers that do not set the new inputs: the new steps are skipped and the existing
steps receive empty values, which mean the action's or runner's default.

The `run` commands and every process they start run at low CPU priority (`nice -n 10`), on every runner, so a self-hosted runner on a
developer's machine leaves that machine usable. This does not limit memory or the number of test processes, nor what WSL as a
whole takes from Windows: the WSL limits live in the host's `.wslconfig`. `setup` and `install` keep normal priority. A caller on `@main`
gets it on its next run; one that pins a commit SHA, when it moves that SHA.

There is no runner input: `vars` in a called workflow resolves to the caller repository's variables, so the workflow reads
`CI_RUNNERS` itself.

## Skip a verified push

A pull request that is up to date with `main` is tested with exactly the content its merge puts there. To not run the suite again on that
push, the caller sets the input and grants the job two more read permissions:

```yaml
jobs:
  verify:
    permissions:
      contents: read
      actions: read
      pull-requests: read
    uses: agusand-personal-organization/.github/.github/workflows/node-ci.yml@main
    with:
      os: ${{ (github.event_name != 'pull_request' || github.base_ref == 'main') && '["ubuntu-24.04","windows-2025"]' || '["ubuntu-24.04"]' }}
      skip-verified-push: true
      run: npm test
```

On a `push`, a short job (`Verified push check`) decides first. It skips the suite only when all of these hold:

- the pushed commit is the merge commit GitHub records for a merged pull request;
- that pull request's head commit contains the commit the branch had before the push, so the run tested the head's own content (this does
  not hold when `main` was force-pushed after the run: run the pull request again in that case, before merging it, with
  a new run, for example by closing and reopening it; "Re-run jobs" tests the old merge commit again);
- the pushed Git tree equals the tree of that head commit;
- the latest `pull_request` run of the same workflow for that head commit succeeded;
- that run has a successful job for every image in `os`, so a run on Ubuntu only does not count when `os` also has Windows.

The caller has to keep two things true, because the decision job cannot see them:

- `os` is the [expression by pull request base](docs/repository-standard.md#1-ci-runs-on-ubuntu-and-windows), as above. The base of the
  tested run is not checked: with the same images for every base, a run made before a pull request was retargeted to `main` would count.
  `check-standard` reports `skip-verified-push` without that expression as a deviation of rule 1.
- The calling job runs the same commands, with the same inputs, on pull requests to `main` and on pushes. Only job names and results are compared.

When two calling jobs of the same workflow produce the same `Node <version> / <image>` name, the suite runs, because one could vouch for the
other. This cannot be detected when one of them was skipped on the pull request: GitHub then lists it by the calling job's name alone. Do not
set the input in a workflow with two such jobs when one has an `if:` that can skip it on a pull request.

When a condition does not hold, or on an API error or a missing permission, the suite runs and the job's log says why. Every other event runs the
suite without this job, which then shows as skipped. A job of the caller that `needs` this one must not rely on the suite having run on the push.

The permissions belong to the caller because a called workflow
[can only reduce them](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations#supported-keywords-for-jobs-that-call-a-reusable-workflow).
A caller that does not set the input needs only `contents: read`, as before.

## Private dependencies

A caller whose `npm ci` resolves dependencies from private repositories of its own organization lists them and passes one token:

```yaml
jobs:
  verify:
    # Secrets are empty for fork pull requests; skip them instead of failing.
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    uses: agusand-personal-organization/.github/.github/workflows/node-ci.yml@main
    with:
      path: app
      private-dependencies: |
        [{"repository": "agusand-personal-organization/some-library", "ref": "<40-hex commit>", "path": "private-dependencies/some-library"}]
      setup: node scripts/ci-git-config.mts
      run: npm test
    secrets:
      checkout-token: ${{ secrets.CI_DEPENDENCIES_TOKEN }}
```

| Point | Behaviour |
|-------|-----------|
| Entries | Any number, each exactly `repository` (`<caller owner>/<name>`), `ref` (a full 40-character commit SHA) and `path` (relative, no `.`, `..` or `.git` segments). Anything else fails the job with an `::error::` naming the entry index. |
| Token | Pass it explicitly under `secrets:`, never `secrets: inherit`. An absent token, or one starting with `NOT_CONFIGURED`, fails the job with an `::error::` that does not print it. |
| Where the token goes | Only to the one `Check out private dependencies` step, which validates the list and fetches each entry with `git`; it hands the token to `git fetch` through the process environment (`GIT_CONFIG_*`), never as an argument, and no checkout leaves it in `.git/config` (the step fails if one does). `setup`, `install` and `run` never receive it. Adding a dependency is one more entry in the list. |
| Cleanup | The checkout step records each path it creates in a manifest, before creating it; a last step (`if: always()`) removes exactly those directories (any that resolve outside the workspace are ignored) and the manifest, so the rules live in the checkout step alone. The copies `npm ci` installed stay in the caller's `node_modules` and in the npm cache (`~/.npm`) on a persistent self-hosted runner: use ephemeral runners, or remove what must not stay at the end of `run`. |
| npm | Gets no token: point Git at the local checkouts in `setup` (for example `url.<file URL>.insteadOf` written as `GIT_CONFIG_*` to `$GITHUB_ENV`) and allow the `file` protocol in `install` (`GIT_ALLOW_PROTOCOL=file npm ci`). |
| Fork pull requests | Receive no secrets; the caller's job-level `if:` above skips them. Never call this workflow with the token from `pull_request_target` or `workflow_run` on a fork's ref: that runs fork code with the secret. |
| Dependabot | Dependabot pull requests read Dependabot secrets, not Actions secrets: store the same token as a Dependabot secret with the same name, or their job fails at the token check. |
| Residual risk | The token lives only in the checkout step's environment and in the environment of its `git fetch` child; never in an argument, a file or Git config, and the `install` and `run` steps never see it. It is still a secret of the same job as the caller's `install` and `run` code, so code that can read process memory on the runner could read the job's secrets. Use a fine-grained token, read-only (Contents: read), scoped to the listed repositories, with a short expiry. |
| Known limits | The cleanup step checks that a recorded path is inside the workspace by its text, not through symlinks, so a symlink in the workspace that points outside is followed. It removes only the listed directories: empty parents created for a nested path (for example `private-dependencies/`) stay. |

## Switch runners

```bash
gh variable set CI_RUNNERS -R agusand-personal-organization/<repo> --body self-hosted    # self-hosted runners
gh variable set CI_RUNNERS -R agusand-personal-organization/<repo> --body github-hosted  # GitHub-hosted runners
```

Any value other than `self-hosted`, or no variable at all, selects GitHub-hosted runners. On self-hosted runners the workflow also turns
off the Actions npm cache (rule 6).

## Security rule

This repository is public and the organization has self-hosted runners. **No workflow in this repository may be triggered by anything
other than `workflow_call`**: no `push`, `pull_request`, `pull_request_target`, `schedule`, `workflow_dispatch` or any other event. A pull
request from a fork must never be able to run code on a self-hosted runner. Changes to this repository are checked by reading the
workflow and by a calling repository's run, not by CI here.

The same concern applies to a public calling repository: keep its `CI_RUNNERS` unset (GitHub-hosted) unless self-hosted runners are
not available to that repository's pull requests from forks.

## What the shared workflow does not cover

| Need | How the caller handles it |
|------|---------------------------|
| A build or setup command between install and checks | Put it first in `run` (for example `npm run build` on its own line), or replace `install` (for example `npm ci && npm run build`). |
| Any step that needs another secret or another action | The shared workflow takes only `checkout-token` (for [private dependencies](#private-dependencies)) and has a fixed list of steps. Write the job in the repository itself from the [reference workflow](docs/repository-standard.md#reference-workflow), keeping rules 1-6 and 8, and add the steps there. |
| Package managers other than npm | Same as above: the cache settings and default install assume npm. |
| `.gitattributes`, test isolation, delivery (rules 7, 9, 10) | Done in the repository and its pull requests; see the [standard](docs/repository-standard.md). |

The workflow is referenced by `@main`, so callers receive its changes on their next run. Keep changes to its inputs backward compatible.
Every action it uses is pinned by full commit SHA with the version in a comment (for example
`actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1`); update a pin by resolving the new tag to its commit.
