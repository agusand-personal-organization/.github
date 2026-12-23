# Repository standard for agusand-personal-organization

Every repository in `agusand-personal-organization` follows the ten rules below. The result: CI runs the same way on Ubuntu and Windows,
one variable chooses GitHub-hosted or self-hosted runners, runs do not pile up or hang, and every pull request can be reviewed one commit
at a time.

## Quick path

1. Call the [shared workflow](../README.md#use-the-shared-workflow) from `.github/workflows/ci.yml`. It covers rules 1, 2, 4, 6 and 8;
   the caller adds rules 3 and 5. Private dependencies of the organization are covered too: see
   [private dependencies](#private-dependencies). A repository that cannot use it copies the [reference workflow](#reference-workflow) instead.
2. Add `.gitattributes` with `* text=auto eol=lf` ([rule 7](#7-line-endings-are-lf-everywhere)).
3. Set the runner variable: `gh variable set CI_RUNNERS -R agusand-personal-organization/<repo> --body self-hosted`.
4. Go through the [compliance checklist](#compliance-checklist) and copy it into the pull request that adopts the standard.

## Scope

| Applies to | Detail |
|------------|--------|
| Repositories | Every repository of `agusand-personal-organization` that contains code. |
| Data-only repositories | Rules 7 and 10 apply. Rules 1-6, 8 and 9 apply once the repository has a CI workflow or tests. |
| Exceptions | Allowed when the reason is written next to the deviation (a YAML comment or a line in the repository README). A whole workflow file excepted from rules 1-6 or 8 carries a [`standard-exception` marker](#exception-marker). |

## The standard

| # | Rule | Reason |
|---|------|--------|
| 1 | CI runs on Ubuntu and Windows, Node 24 | Developers and runners use both systems; path, shell and line-ending bugs only show on one of them. |
| 2 | The `CI_RUNNERS` variable chooses the runners | One switch moves a repository between GitHub-hosted and self-hosted runners without editing the workflow. |
| 3 | `concurrency` cancels superseded pull request runs only | A new push makes the previous run of the same pull request useless; it should not hold a runner. Other runs get their own group, so no merged commit loses its result. |
| 4 | Every job has `timeout-minutes` (30 unless justified) | A hung step must not hold a runner for the 6-hour default. |
| 5 | `push` only on `main`, plus `pull_request` | A push to a pull request branch would otherwise run CI twice for the same commit. |
| 6 | No Actions npm cache on self-hosted runners | The runner's `~/.npm` is shared and persistent; saving and restoring it through the Actions cache moves gigabytes and adds minutes to every run. |
| 7 | `.gitattributes` forces LF | Windows runners check out with `core.autocrlf=true`, which breaks byte comparisons, formatters and generated files. |
| 8 | `NPM_CONFIG_SCRIPT_SHELL: bash` when scripts use POSIX syntax | On Windows npm runs package scripts through `cmd.exe`, which does not understand POSIX shell syntax. |
| 9 | Tests never touch the real home or an enclosing repository | A test must not change the developer's or runner's configuration, nor depend on it. |
| 10 | One pull request per session, reviewable commits | A reviewer can read and verify each commit alone. |

### 1. CI runs on Ubuntu and Windows

```yaml
strategy:
  fail-fast: false
  matrix:
    os: [ubuntu-latest, windows-latest]
steps:
  - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
    with:
      node-version: 24
```

`fail-fast: false` keeps the other system running when one fails, so one run shows both results. Pinned images (`ubuntu-24.04`,
`windows-2025`) also comply.

A caller of the shared workflow may leave Windows out of pull requests whose base is not `main` (see
[`develop`](#integration-branch-develop)). `check-standard` accepts only this expression, with any image versions:

```yaml
with:
  # Windows runs on everything except a pull request to a branch other than main.
  os: ${{ (github.event_name != 'pull_request' || github.base_ref == 'main') && '["ubuntu-24.04","windows-2025"]' || '["ubuntu-24.04"]' }}
```

### 2. Runner selection with `CI_RUNNERS`

```yaml
# Self-hosted runners when the CI_RUNNERS repository variable is 'self-hosted'; GitHub-hosted otherwise.
runs-on: ${{ fromJSON(vars.CI_RUNNERS == 'self-hosted' && matrix.selfHosted || format('["{0}"]', matrix.os)) }}
strategy:
  matrix:
    os: [ubuntu-latest, windows-latest]
    include:
      - os: ubuntu-latest
        selfHosted: '["self-hosted","Linux","X64"]'
      - os: windows-latest
        selfHosted: '["self-hosted","Windows","X64"]'
```

Switch a repository:

```bash
gh variable set CI_RUNNERS -R agusand-personal-organization/<repo> --body self-hosted    # self-hosted runners
gh variable set CI_RUNNERS -R agusand-personal-organization/<repo> --body github-hosted  # GitHub-hosted runners
```

Any value other than `self-hosted`, or no variable at all, selects GitHub-hosted runners. A public repository keeps GitHub-hosted runners
unless self-hosted runners are not available to pull requests from forks.

### 3. `concurrency`

```yaml
# A new push to a pull request cancels that pull request's run still in progress; every other run (main, schedule, manual) is independent.
concurrency:
  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

Only pull request runs share a group, so only they are cancelled. Every other run (push to `main`, schedule, manual dispatch) gets its own
group from `github.run_id`: GitHub keeps at most one pending run per group and a newer one cancels it, so a shared `main` group could drop
the run of a merged commit.

### 4. Job timeout

```yaml
jobs:
  verify:
    # A hung step (for example a network stall on a self-hosted runner) must not hold the runner for hours.
    timeout-minutes: 30
```

A value above 30 needs a comment with the measured duration that justifies it.

### 5. Triggers

```yaml
on:
  push:
    branches: [main]
  pull_request:
```

`workflow_dispatch` and `schedule` may be added. A `push` trigger for other branches is allowed only in a separate, manual-purpose workflow
(for example a stress run).

The `push` trigger stays even when the pull request already ran the suite: with
[`skip-verified-push`](../README.md#skip-a-verified-push) the shared workflow skips only the pushes whose content already passed on every image. That input requires the `os` expression of
[rule 1](#1-ci-runs-on-ubuntu-and-windows).

#### Exception marker

A manual-purpose workflow that deviates on purpose (for example a stress run that is never cancelled and needs a long timeout) says so
in its first lines:

```yaml
# standard-exception: 3, 4, 5 -- Manual stress run: started by hand or by a push to the stress branch, never cancelled; measured 95 minutes.
name: Stress
```

| Part | Requirement |
|------|-------------|
| Place | A comment line starting at column 0 with exactly `# standard-exception:`, in the comment block before the first YAML line. Several markers may follow each other. |
| Rule ids | Comma-separated ids of the rules checked per workflow file: 1-6 and 8. Rules 7, 9 and 10 apply to the whole repository and cannot be excepted here. |
| Reason | Required, after `--`: why the workflow deviates (and, for rule 4, the measured duration). |

The exception covers only the listed rules and only that file; the same rules still apply to every other workflow. `check-standard`
reports the excepted points with status `exception` and the reason, and the repository still complies. A marker without a reason,
with an unknown rule id or with a repository-wide rule excepts nothing and is itself reported as a deviation.

### 6. No Actions npm cache on self-hosted runners

```yaml
- uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
  with:
    node-version: 24
    # Self-hosted runners keep ~/.npm between runs; the Actions cache would move gigabytes for nothing.
    cache: ${{ vars.CI_RUNNERS != 'self-hosted' && 'npm' || '' }}
    package-manager-cache: ${{ vars.CI_RUNNERS != 'self-hosted' }}
```

`package-manager-cache` matters too: `setup-node` v5 and later turn the npm cache on automatically when `package.json` declares
`packageManager`. A workflow that configures no cache complies as long as no `package.json` declares `packageManager`.

### 7. Line endings are LF everywhere

`.gitattributes` at the repository root:

```gitattributes
# Windows runners check out with core.autocrlf=true; keep every text file LF on every platform.
* text=auto eol=lf
```

Path-specific rules (for example `*.png binary`) may follow the first line.

### 8. POSIX shell for package scripts

```yaml
jobs:
  verify:
    env:
      # npm runs package scripts through cmd.exe on Windows; the scripts need a POSIX shell (Git Bash on Windows).
      NPM_CONFIG_SCRIPT_SHELL: bash
```

Only needed when a `package.json` script uses POSIX syntax (`&&` chains with `export`, `$VAR`, `rm -rf`, globs, and so on). The shared
workflow always sets it.

### 9. Tests stay out of the real home and enclosing repositories

Each test that runs a CLI, Git or the product under test:

| Isolate | How |
|---------|-----|
| User home | A fresh temporary directory (`mkdtemp`) passed as `HOME` and `USERPROFILE` (Windows reads `USERPROFILE`). |
| Enclosing repository | `GIT_CEILING_DIRECTORIES` set to the parent of the test's temporary directory, so Git never finds the repository the tests run from. |
| Cleanup | The test removes its temporary directories in teardown. |

```ts
const home = await mkdtemp(join(tmpdir(), 'test-home-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CEILING_DIRECTORIES: dirname(home) };
```

### 10. Delivery: one pull request per session, reviewable commits

| Rule | Detail |
|------|--------|
| One pull request per session | A working session delivers one pull request. Genuinely separate work goes to a stacked pull request, not into the same one. |
| Each commit is a complete unit | Code, its tests and its docs land in the same commit. |
| At most ~400 authored lines per commit | Generated files and lockfiles do not count. A larger unit is split along a real boundary, never by compressing code. |
| Fixes are new commits | Review findings are answered with new commits; history the reviewer already read is not rewritten. |
| Push once at the end when possible | Every push starts CI; one push per session saves runner time. |

## Integration branch `develop`

Guidance, not a numbered rule. A repository where several sessions work at once integrates them in batches, so the full suite runs once per
batch:

| Point | Detail |
|-------|--------|
| What `develop` is | The branch where finished work waits for the next batch. Sessions open their pull requests to it; those run on Ubuntu only ([rule 1](#1-ci-runs-on-ubuntu-and-windows)). |
| Who merges to it | Only the coordinator session. The other sessions leave their pull requests ready and do not merge. |
| How a batch reaches `main` | Only through a pull request from `develop` to `main` whose full suite passed on Ubuntu and Windows. |
| When it is merged | While `develop` is up to date with `main`: it must contain `main`'s latest commit before its pull request is merged. The suite then tested exactly the content that reaches `main`, and `skip-verified-push` does not repeat it; otherwise the push runs the suite again. |
| How it is merged | With a merge commit, not squashed or rebased, so `develop` can fast-forward to `main` afterwards. After any other merge, or when `develop` already has newer commits, merge `main` into `develop` before the next batch, or its push repeats the suite. |

## Local verification and CI

Guidance, not a numbered rule: `check-standard` does not check it. CI already runs the full suite on Ubuntu and Windows before `main`; local runs
catch what CI would catch later, faster, and do not repeat CI.

| Where | What runs |
|-------|-----------|
| Locally, before pushing | The type check or build, `git diff --check`, and the test files of the areas the change touches. A failure shows there first and is fastest to diagnose. |
| CI | The full test suite on Ubuntu and Windows (Ubuntu only for pull requests to `develop`). Run the full suite locally only to reproduce or diagnose a CI failure, or in a repository with no CI yet. |

- **Self-hosted runners share the machine.** A runner may run on a developer's machine. A full local suite, another session's tests or
  several agents running at once compete with the runner's job and cause timeouts that look like test failures. Do not run a full local
  suite while that machine's runner has a job. When a CI failure is a timeout, check the machine's load and re-run the failed job before
  changing code. The shared workflow runs the `run` commands at low CPU priority (a caller on `@main` gets it on its next run, one
  that pins a commit SHA when it moves that SHA); it does not limit memory, the number of test processes or what WSL as a whole takes
  from Windows (the WSL limits live in the host's `.wslconfig`).
- **Verification plans say the same.** An agent-written verification plan (spec) states "focused tests, type check and diff check
  locally; full suite on CI", not "npm test".

## Private dependencies

A repository whose install needs private repositories of the organization keeps using the shared workflow:

| Rule | Detail |
|------|--------|
| List them pinned | `private-dependencies` lists any number of entries of `repository` (same owner as the caller), `ref` (full commit SHA) and `path`. |
| One explicit read-only token | The caller passes a Contents:read token as the `checkout-token` secret by name, never with `secrets: inherit`. A missing or `NOT_CONFIGURED*` placeholder token fails the job with an `::error::` that does not print it. |
| npm gets no token | The token reaches only the one `Check out private dependencies` step, which fetches each entry with `git` and passes the token through the process environment, never an argument or `.git/config`; a final `always()` step removes exactly the directories that step recorded, but not the installed copies in `node_modules` and the npm cache, which stay on a persistent runner (use ephemeral runners, or remove them in `run`). Use a fine-grained, Contents:read, repository-scoped token with a short expiry. Git is pointed at the local checkouts in `setup` (`url.<file URL>.insteadOf`) and `install` allows only the `file` protocol (`GIT_ALLOW_PROTOCOL=file npm ci`). |
| No fork access | The calling job skips fork pull requests with a job-level `if:`; they receive no secrets anyway. |

The [README](../README.md#private-dependencies) has the calling snippet and the inputs.

## Reference workflow

For a repository that cannot use the shared workflow (for example it needs another secret or extra actions),
`.github/workflows/ci.yml` written in the repository itself. It satisfies rules 1-6 and 8. Replace the steps after `npm ci` with the
repository's own checks and add the extra steps where they belong.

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
    name: Node 24 / ${{ matrix.os }}
    # Self-hosted runners when the CI_RUNNERS repository variable is 'self-hosted'; GitHub-hosted otherwise.
    runs-on: ${{ fromJSON(vars.CI_RUNNERS == 'self-hosted' && matrix.selfHosted || format('["{0}"]', matrix.os)) }}
    env:
      # npm runs package scripts through cmd.exe on Windows; the scripts need a POSIX shell (Git Bash on Windows).
      # Remove when no package script uses POSIX shell syntax.
      NPM_CONFIG_SCRIPT_SHELL: bash
    # A hung step (for example a network stall on a self-hosted runner) must not hold the runner for hours.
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
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 24
          # Self-hosted runners keep ~/.npm between runs; the Actions cache would move gigabytes for nothing.
          cache: ${{ vars.CI_RUNNERS != 'self-hosted' && 'npm' || '' }}
          package-manager-cache: ${{ vars.CI_RUNNERS != 'self-hosted' }}
      - run: npm ci
      # Project checks: keep the ones the repository has, in this order.
      - name: Typecheck
        run: npm run typecheck
      - name: Lint
        run: npm run lint
      - name: Test
        run: npm test
```

## Compliance checklist

Copy into the pull request that adopts or changes the standard:

```markdown
- [ ] 1. CI matrix runs on Ubuntu and Windows with Node 24 (`fail-fast: false`; Ubuntu only is allowed for pull requests to a base other than `main`), through the shared workflow or the reference workflow.
- [ ] 2. `runs-on` uses `CI_RUNNERS` with self-hosted labels for each OS; the repository variable is set.
- [ ] 3. `concurrency` group per workflow and pull request, cancelling only pull request runs; every other run uses `github.run_id`.
- [ ] 4. Every job has `timeout-minutes` (30, or a comment justifying more).
- [ ] 5. `push` runs only on `main`; `pull_request` covers branches.
- [ ] 6. `setup-node` disables `cache` and `package-manager-cache` when `CI_RUNNERS` is `self-hosted`.
- [ ] 7. `.gitattributes` starts with `* text=auto eol=lf`.
- [ ] 8. `NPM_CONFIG_SCRIPT_SHELL: bash` is set if any package script uses POSIX shell syntax.
- [ ] 9. Tests isolate `HOME`/`USERPROFILE` and set `GIT_CEILING_DIRECTORIES`.
- [ ] 10. One pull request for the session; each commit is a complete unit of at most ~400 authored lines; fixes are new commits.
```

Rules 1-8 can be checked for every repository of the organization at once with the local command
[`node scripts/check-standard.ts`](../README.md#check-compliance); its output names private repositories, so do not paste it publicly.
