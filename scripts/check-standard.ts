// Local compliance check of the repository standard (docs/repository-standard.md).
//
//   node scripts/check-standard.ts [--org NAME] [--json]
//
// Uses the caller's own `gh` authentication to read each non-archived repository of the organization and reports, per
// rule, whether it complies and where it deviates. The report names private repositories: never paste it publicly and
// never commit it. This stays a local command on purpose: no workflow of this public repository may run it.
//
// Rule evaluation (scripts/lib/rules.ts) is pure over the fetched file contents; only run() here talks to gh.

import { execFile } from 'node:child_process';

import { evaluateRepo, exitCodeFor, formatJson, formatTable, type RepoInput } from './lib/rules.ts';

export class GhCommandError extends Error {
  readonly stderr: string;
  readonly binaryMissing: boolean;
  constructor(stderr: string, binaryMissing: boolean) {
    super(binaryMissing ? 'gh not found' : stderr);
    this.stderr = stderr;
    this.binaryMissing = binaryMissing;
  }
}

/** Runs `gh` with the given arguments and resolves with stdout; rejects with GhCommandError. */
export type GhRunner = (args: readonly string[]) => Promise<string>;

class UsageError extends Error {}

export const execGh: GhRunner = (args) => new Promise((resolve, reject) => {
  execFile('gh', [...args], { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    if (error === null) {
      resolve(stdout);
      return;
    }
    const missing = 'code' in error && error.code === 'ENOENT';
    reject(new GhCommandError(String(stderr), missing));
  });
});

function ghFailure(error: unknown, what: string): Error {
  if (!(error instanceof GhCommandError)) return error instanceof Error ? error : new Error(String(error));
  if (error.binaryMissing) return new UsageError('gh CLI not found: install it from https://cli.github.com and run gh auth login');
  const text = error.stderr;
  if (/gh auth login|HTTP 401|authentication required/i.test(text)) return new UsageError('gh is not authenticated: run gh auth login');
  if (/rate limit/i.test(text)) return new UsageError(`GitHub API rate limit reached while reading ${what}: wait and run again`);
  const first = text.split(/\r?\n/).find((l) => l.trim() !== '') ?? 'unknown error';
  if (/HTTP 403/.test(text)) {
    return new UsageError(`gh api ${what}: ${first.trim()} (the authenticated account needs read access to repository contents and Actions variables)`);
  }
  return new UsageError(`gh api ${what} failed: ${first.trim()}`);
}

/** gh api call; null when GitHub answers 404. */
async function ghApi(gh: GhRunner, args: readonly string[], what: string): Promise<string | null> {
  try {
    return await gh(['api', ...args]);
  } catch (error) {
    if (error instanceof GhCommandError && /HTTP 404/.test(error.stderr)) return null;
    throw ghFailure(error, what);
  }
}

function record(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : undefined;
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`gh api ${what}: unexpected non-JSON answer`);
  }
}

interface RepoMeta { name: string; visibility: string; branch: string }

async function listRepos(gh: GhRunner, org: string): Promise<RepoMeta[]> {
  const path = `orgs/${org}/repos?per_page=100&type=all`;
  const out = await ghApi(gh, ['--paginate', path, '--jq', '.[] | {name, archived, visibility, default_branch}'], path);
  if (out === null) throw new UsageError(`organization "${org}" not found or not visible to the authenticated gh account: check --org`);
  const repos: RepoMeta[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const r = record(parseJson(line, path));
    if (r === undefined || typeof r['name'] !== 'string' || r['archived'] === true) continue;
    repos.push({
      name: r['name'],
      visibility: typeof r['visibility'] === 'string' ? r['visibility'] : 'unknown',
      branch: typeof r['default_branch'] === 'string' ? r['default_branch'] : 'main',
    });
  }
  return repos.sort((a, b) => a.name.localeCompare(b.name));
}

async function fetchRepo(gh: GhRunner, org: string, meta: RepoMeta): Promise<RepoInput> {
  const base = `repos/${org}/${meta.name}`;
  const ref = `?ref=${encodeURIComponent(meta.branch)}`;
  const raw = (path: string): Promise<string | null> =>
    ghApi(gh, ['-H', 'Accept: application/vnd.github.raw+json', `${base}/contents/${path}${ref}`], `${base}/contents/${path}`);
  const listing = async (path: string): Promise<Array<Record<string, unknown>> | null> => {
    const where = `${base}/contents${path === '' ? '' : `/${path}`}`;
    const out = await ghApi(gh, [`${where}${ref}`], where);
    if (out === null) return null;
    const data = parseJson(out, where);
    return Array.isArray(data) ? data.map(record).filter((e): e is Record<string, unknown> => e !== undefined) : [];
  };

  const input: RepoInput = {
    name: meta.name, visibility: meta.visibility, empty: false, workflows: [], gitattributes: null, packageJson: null, ciRunners: null,
  };
  const root = await listing('');
  if (root === null) return { ...input, empty: true };
  const names = new Set(root.map((e) => e['name']).filter((n): n is string => typeof n === 'string'));
  if (names.has('.github')) {
    const entries = (await listing('.github/workflows')) ?? [];
    for (const entry of entries) {
      const path = entry['path'];
      if (entry['type'] !== 'file' || typeof path !== 'string' || !/\.ya?ml$/.test(path)) continue;
      const content = await raw(path);
      if (content !== null) input.workflows.push({ path, content });
    }
  }
  if (names.has('.gitattributes')) input.gitattributes = await raw('.gitattributes');
  if (names.has('package.json')) input.packageJson = await raw('package.json');
  const variablePath = `${base}/actions/variables/CI_RUNNERS`;
  const variable = await ghApi(gh, [variablePath], variablePath);
  if (variable !== null) {
    const value = record(parseJson(variable, variablePath))?.['value'];
    input.ciRunners = typeof value === 'string' ? value : null;
  }
  return input;
}

async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      const item = items[index];
      if (item !== undefined) results[index] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const USAGE = 'usage: node scripts/check-standard.ts [--org NAME] [--json]';

export interface RunDeps { gh: GhRunner; stdout: (text: string) => void; stderr: (text: string) => void }

/** Runs the command; resolves with the exit code: 0 all comply, 1 any deviation, 2 usage or gh error. */
export async function run(argv: readonly string[], deps: RunDeps): Promise<number> {
  let org = 'agusand-personal-organization';
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') {
      deps.stdout(`${USAGE}\nExit codes: 0 all repositories comply, 1 any deviates, 2 usage or gh error.\n`);
      return 0;
    } else if (arg === '--org') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-') || value === '') {
        deps.stderr(`--org needs an organization name\n${USAGE}\n`);
        return 2;
      }
      org = value;
      i++;
    } else {
      deps.stderr(`unknown argument: ${arg ?? ''}\n${USAGE}\n`);
      return 2;
    }
  }
  try {
    const repos = await listRepos(deps.gh, org);
    const inputs = await mapLimited(repos, 4, (meta) => fetchRepo(deps.gh, org, meta));
    const reports = inputs.map((input) => evaluateRepo(org, input));
    deps.stdout(json ? formatJson(org, reports) : formatTable(org, reports));
    return exitCodeFor(reports);
  } catch (error) {
    deps.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2), {
    gh: execGh,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
