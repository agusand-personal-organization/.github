// Rule evaluation of the repository standard (docs/repository-standard.md): pure functions over fetched file contents,
// plus the report formatters. No network access here; scripts/check-standard.ts fetches the files with gh.

import { parseYaml, YamlError, type Yaml, type YamlMap } from './yaml.ts';

export type Status = 'ok' | 'deviation' | 'exception' | 'n/a' | 'manual';
/** A deviation excused by a standard-exception marker in the workflow file it was found in. */
export interface RuleException { point: string; reason: string }
export interface RuleResult { id: number; title: string; status: Status; points: string[]; exceptions: RuleException[] }
export interface RepoReport { repo: string; visibility: string; compliant: boolean; rules: RuleResult[] }
export interface WorkflowFile { path: string; content: string }
export interface RepoInput {
  name: string;
  visibility: string;
  /** The repository has no commits. */
  empty: boolean;
  workflows: WorkflowFile[];
  gitattributes: string | null;
  packageJson: string | null;
  /** Value of the CI_RUNNERS repository variable, null when unset. */
  ciRunners: string | null;
}

export const RULES: ReadonlyArray<{ id: number; title: string }> = [
  { id: 1, title: 'Ubuntu and Windows, Node 24' },
  { id: 2, title: 'CI_RUNNERS chooses the runners' },
  { id: 3, title: 'concurrency cancels PR runs only' },
  { id: 4, title: 'Every job has timeout-minutes' },
  { id: 5, title: 'push only on main, plus pull_request' },
  { id: 6, title: 'No Actions npm cache on self-hosted' },
  { id: 7, title: '.gitattributes forces LF' },
  { id: 8, title: 'NPM_CONFIG_SCRIPT_SHELL bash' },
  { id: 9, title: 'Tests isolate home and repository' },
  { id: 10, title: 'One PR per session, reviewable commits' },
];

const MANUAL: ReadonlyMap<number, string> = new Map([
  [9, 'not mechanically checkable: review that tests set HOME/USERPROFILE and GIT_CEILING_DIRECTORIES'],
  [10, 'not mechanically checkable: review pull requests and commits'],
]);

const CI_RULES = [1, 2, 3, 5, 6, 8] as const;
/** Rules a standard-exception marker may name: the ones evaluated per workflow file. */
const WORKFLOW_RULES: readonly number[] = [...CI_RULES, 4].sort((a, b) => a - b);
const MARKER = /^# standard-exception:(.*)$/;
const MARKER_SYNTAX = '"# standard-exception: <rule ids> -- <reason>"';
export const STANDARD_GROUP = "${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id }}";
export const STANDARD_CANCEL = "${{ github.event_name == 'pull_request' }}";
const IMAGES = String.raw`'(\[\s*"[^"'\\\s]+"(?:\s*,\s*"[^"'\\\s]+")*\s*\])'`;
/** The os input that leaves Windows out only for a pull request whose base is not main, with spaces between tokens; captures both image lists. */
const OS_BY_BASE = new RegExp(`^${[
  String.raw`\$\{\{`, String.raw`\(`, String.raw`github\.event_name`, '!=', "'pull_request'", String.raw`\|\|`, String.raw`github\.base_ref`, '==', "'main'",
  String.raw`\)`, '&&', IMAGES, String.raw`\|\|`, IMAGES, String.raw`\}\}`,
].join(String.raw`\s*`)}$`);
const NPM_DEFAULT_TEST = 'echo "Error: no test specified" && exit 1';
const POSIX_PATTERNS: readonly RegExp[] = [
  /\$\{?[A-Za-z_]/, /\$\(/, /`/, /(^|[\s;&|])export\s/, /(^|[\s;&|])rm\s+-/, /(^|[\s;&|])mkdir\s+-p\b/, /(^|[\s;&|])cp\s+-/,
  /'/, /\/dev\/null/, /(^|[;&|]\s*)[A-Za-z_][A-Za-z0-9_]*=\S*\s+\S/,
];

function isMap(v: Yaml | undefined): v is YamlMap {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function str(v: Yaml | undefined): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
function strList(v: Yaml | undefined): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== 'string') return undefined;
    out.push(item);
  }
  return out;
}
function norm(expr: string): string {
  return expr.replace(/\s+/g, '');
}
function show(v: Yaml | undefined): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  return Array.isArray(v) ? `[${v.map(show).join(', ')}]` : JSON.stringify(v);
}

interface PackageInfo { scripts: Map<string, string>; packageManager: boolean }

function readPackageJson(text: string): PackageInfo | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  const scripts = new Map<string, string>();
  const rawScripts: unknown = 'scripts' in data ? data.scripts : undefined;
  if (typeof rawScripts === 'object' && rawScripts !== null) {
    for (const [name, body] of Object.entries(rawScripts)) if (typeof body === 'string') scripts.set(name, body);
  }
  return { scripts, packageManager: 'packageManager' in data && typeof data.packageManager === 'string' };
}

function triggersOf(doc: YamlMap): YamlMap {
  const on = doc['on'];
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) {
    const map: YamlMap = {};
    for (const name of on) if (typeof name === 'string') map[name] = null;
    return map;
  }
  return isMap(on) ? on : {};
}

/** A CI workflow runs on pull requests or on branch pushes (a tags-only push, e.g. a release, is not CI). */
function isCiWorkflow(triggers: YamlMap): boolean {
  if ('pull_request' in triggers) return true;
  if (!('push' in triggers)) return false;
  const push = triggers['push'];
  if (!isMap(push)) return true;
  const tagsOnly = !('branches' in push) && !('branches-ignore' in push) && ('tags' in push || 'tags-ignore' in push);
  return !tagsOnly;
}

interface Workflow { file: string; doc: YamlMap; comments: Map<string, string>; ci: boolean }

class Findings {
  readonly deviations = new Map<number, string[]>();
  readonly excepted = new Map<number, RuleException[]>();
  readonly notApplicable = new Map<number, string>();
  /** Valid standard-exception markers: workflow file path -> rule id -> reason. */
  readonly exceptions = new Map<string, Map<number, string>>();
  /** Records a deviation, or an exception when the point lies in a workflow file whose marker names the rule. */
  add(rule: number, point: string): void {
    for (const [file, rules] of this.exceptions) {
      const reason = rules.get(rule);
      const inFile = point.startsWith(file) && (point[file.length] === ':' || point[file.length] === ' ');
      if (reason === undefined || !inFile) continue;
      const list = this.excepted.get(rule) ?? [];
      if (!list.some((e) => e.point === point)) list.push({ point, reason });
      this.excepted.set(rule, list);
      return;
    }
    this.deviate(rule, point);
  }
  /** Records a deviation no marker can except. */
  deviate(rule: number, point: string): void {
    const list = this.deviations.get(rule) ?? [];
    if (!list.includes(point)) list.push(point);
    this.deviations.set(rule, list);
  }
}

/**
 * Reads the standard-exception markers of a workflow file: lines `# standard-exception: <rule ids> -- <reason>` at column 0 in the
 * comment block before the first YAML line. A valid marker registers its rules for this file; an invalid one excepts nothing and is a
 * deviation under the rules it names (every workflow rule when it names none).
 */
function readMarkers(f: Findings, file: string, content: string): void {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== '' && !trimmed.startsWith('#')) break;
    const body = MARKER.exec(line)?.[1];
    if (body === undefined) continue;
    const separator = body.indexOf('--');
    const reason = separator < 0 ? '' : body.slice(separator + 2).trim();
    const ids = (separator < 0 ? body : body.slice(0, separator)).split(',').map((s) => s.trim()).filter((s) => s !== '');
    const isRule = (s: string): boolean => RULES.some((r) => String(r.id) === s);
    const known = ids.filter(isRule).map(Number);
    const unknown = ids.filter((s) => !isRule(s));
    const repositoryWide = known.filter((id) => !WORKFLOW_RULES.includes(id));
    const problems: string[] = [];
    if (ids.length === 0) problems.push(`no rule ids; expected ${MARKER_SYNTAX}`);
    if (reason === '') problems.push(`no reason; expected ${MARKER_SYNTAX}`);
    if (unknown.length > 0) problems.push(`unknown rule id ${unknown.join(', ')}`);
    if (repositoryWide.length > 0) {
      problems.push(`rule${repositoryWide.length > 1 ? 's' : ''} ${repositoryWide.join(', ')} ${repositoryWide.length > 1 ? 'are' : 'is'} repository-wide; `
        + `only rules 1-6 and 8 can be excepted in a workflow`);
    }
    if (problems.length > 0) {
      const point = `${file}: invalid standard-exception marker (${problems.join('; ')}); it excepts nothing`;
      for (const id of known.length > 0 ? known : WORKFLOW_RULES) f.deviate(id, point);
      continue;
    }
    const rules = f.exceptions.get(file) ?? new Map<number, string>();
    for (const id of known) if (!rules.has(id)) rules.set(id, reason);
    f.exceptions.set(file, rules);
  }
}

function setupNodeSteps(job: YamlMap): YamlMap[] {
  const steps = Array.isArray(job['steps']) ? job['steps'] : [];
  return steps.filter(isMap).filter((s) => str(s['uses'])?.startsWith('actions/setup-node@') === true);
}

function checkNodeVersion(f: Findings, at: string, value: Yaml | undefined, matrix: YamlMap | undefined, label: string): void {
  if (value === undefined || value === null) {
    f.add(1, `${at}: ${label} has no node-version (expected 24)`);
    return;
  }
  const raw = show(value);
  const ref = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(raw);
  const values = ref?.[1] !== undefined && matrix !== undefined ? (strList(matrix[ref[1]]) ?? [show(matrix[ref[1]])]) : [raw];
  if (!values.some((v) => /^24(\.|$|x)/.test(v))) f.add(1, `${at}: ${label} node-version is ${raw}, expected 24`);
}

function checkUbuntu(f: Findings, at: string, os: string[], label: string): void {
  if (!os.some((o) => o.startsWith('ubuntu-'))) f.add(1, `${at}: ${label} has no ubuntu-* image`);
}

function checkOsList(f: Findings, at: string, os: string[], label: string): void {
  checkUbuntu(f, at, os, label);
  if (!os.some((o) => o.startsWith('windows-'))) f.add(1, `${at}: ${label} has no windows-* image`);
}

/** The images of a JSON array of strings; undefined for any other text. */
function imageList(text: string | undefined): string[] | undefined {
  if (text === undefined) return undefined;
  try {
    const list: unknown = JSON.parse(text);
    return Array.isArray(list) && list.every((x): x is string => typeof x === 'string') ? list : undefined;
  } catch {
    return undefined;
  }
}

function checkSharedCaller(f: Findings, at: string, inputs: YamlMap): void {
  const os = inputs['os'];
  const byBase = OS_BY_BASE.exec(show(os));
  const forMain = imageList(byBase?.[1]);
  const forOthers = imageList(byBase?.[2]);
  if (os !== undefined && os !== null) {
    const list = imageList(show(os));
    if (list !== undefined) {
      checkOsList(f, at, list, 'with.os');
    } else if (forMain !== undefined && forOthers !== undefined) {
      checkOsList(f, at, forMain, 'with.os for main');
      checkUbuntu(f, at, forOthers, 'with.os for other bases');
    } else {
      f.add(1, `${at}: with.os is neither a JSON array of images nor the standard expression by pull request base`);
    }
  }
  // A run on a pull request to another base must not pass for one to main after a retarget: it needs an image fewer.
  const skips = !['', 'false'].includes(show(inputs['skip-verified-push']));
  if (skips && forMain?.some((image) => forOthers?.includes(image) === false) !== true) {
    f.add(1, `${at}: with.skip-verified-push needs the standard os expression by pull request base, with an image that only main gets`);
  }
  if ('node-version' in inputs) checkNodeVersion(f, at, inputs['node-version'], undefined, 'with');
}

function checkOwnJob(f: Findings, wf: Workflow, at: string, job: YamlMap, posixScript: string | undefined, pkg: PackageInfo | undefined): void {
  const strategy = isMap(job['strategy']) ? job['strategy'] : undefined;
  const matrix = strategy !== undefined && isMap(strategy['matrix']) ? strategy['matrix'] : undefined;
  const os = strList(matrix?.['os']);
  const runsOn = show(job['runs-on']);

  // Rule 1
  if (os === undefined) {
    if (typeof matrix?.['os'] === 'string') f.add(1, `${at}: strategy.matrix.os is not a literal list`);
    else f.add(1, `${at}: no strategy.matrix.os with ubuntu-* and windows-* images (runs-on: ${runsOn})`);
  } else {
    checkOsList(f, at, os, 'strategy.matrix.os');
  }
  if (str(strategy?.['fail-fast']) !== 'false') f.add(1, `${at}: strategy.fail-fast is not false`);
  const setups = setupNodeSteps(job);
  if (setups.length === 0) f.add(1, `${at}: no actions/setup-node step`);
  for (const step of setups) {
    const w = isMap(step['with']) ? step['with'] : {};
    checkNodeVersion(f, at, w['node-version'], matrix, 'actions/setup-node');
  }

  // Rule 2
  if (!norm(runsOn).includes("vars.CI_RUNNERS=='self-hosted'")) {
    f.add(2, `${at}: runs-on does not use vars.CI_RUNNERS`);
  } else {
    const fields = [...runsOn.matchAll(/matrix\.([A-Za-z_][\w-]*)/g)].map((m) => m[1] ?? '').filter((n) => n !== 'os');
    if (fields.length === 0) {
      if (!runsOn.includes('"self-hosted"')) f.add(2, `${at}: runs-on has no self-hosted runner labels`);
    } else {
      const include = Array.isArray(matrix?.['include']) ? matrix['include'].filter(isMap) : [];
      for (const field of new Set(fields)) {
        for (const image of os ?? []) {
          const entry = include.find((e) => str(e['os']) === image);
          if (entry === undefined || !show(entry[field]).includes('self-hosted')) {
            f.add(2, `${at}: strategy.matrix.include has no ${field} labels for ${image}`);
          }
        }
      }
    }
  }

  // Rule 6
  const disabledOnSelfHosted = (v: Yaml | undefined): boolean => norm(show(v)).includes("vars.CI_RUNNERS!='self-hosted'");
  for (const step of setups) {
    const w = isMap(step['with']) ? step['with'] : {};
    const cache = w['cache'];
    if (cache !== undefined && cache !== null && cache !== '' && !disabledOnSelfHosted(cache)) {
      f.add(6, `${at}: actions/setup-node cache is not disabled when CI_RUNNERS is self-hosted`);
    }
    const pmCache = w['package-manager-cache'];
    if (pmCache === undefined || pmCache === null) {
      if (pkg?.packageManager === true) {
        f.add(6, `${at}: actions/setup-node package-manager-cache is not disabled when CI_RUNNERS is self-hosted (package.json declares packageManager)`);
      }
    } else if (pmCache !== 'false' && !disabledOnSelfHosted(pmCache)) {
      f.add(6, `${at}: actions/setup-node package-manager-cache is not disabled when CI_RUNNERS is self-hosted`);
    }
  }
  const steps = Array.isArray(job['steps']) ? job['steps'].filter(isMap) : [];
  for (const step of steps) {
    if (str(step['uses'])?.startsWith('actions/cache') !== true) continue;
    const w = isMap(step['with']) ? step['with'] : {};
    if (/npm/.test(show(w['path'])) && !show(step['if']).includes('CI_RUNNERS')) {
      f.add(6, `${at}: ${show(step['uses'])} caches npm files without a CI_RUNNERS condition`);
    }
  }

  // Rule 8
  if (posixScript !== undefined) {
    const jobEnv = isMap(job['env']) ? job['env'] : {};
    const wfEnv = isMap(wf.doc['env']) ? wf.doc['env'] : {};
    const shell = str(jobEnv['NPM_CONFIG_SCRIPT_SHELL']) ?? str(wfEnv['NPM_CONFIG_SCRIPT_SHELL']);
    if (shell !== 'bash') {
      f.add(8, `${at}: NPM_CONFIG_SCRIPT_SHELL is not bash (package.json script "${posixScript}" uses POSIX shell syntax)`);
    }
  }
}

function checkTimeout(f: Findings, at: string, value: Yaml | undefined, comment: string | undefined, label: string): void {
  if (value === undefined || value === null) {
    f.add(4, `${at}: no ${label}`);
    return;
  }
  const minutes = Number(show(value));
  if (Number.isFinite(minutes) && minutes > 30 && !/\d/.test(comment ?? '')) {
    f.add(4, `${at}: ${label} ${show(value)} is above 30 without a comment giving the measured duration`);
  }
}

function checkWorkflowLevel(f: Findings, wf: Workflow): void {
  const triggers = triggersOf(wf.doc);
  // Rule 5
  if (!('pull_request' in triggers)) f.add(5, `${wf.file}: on has no pull_request trigger`);
  if (!('push' in triggers)) {
    f.add(5, `${wf.file}: on has no push trigger, expected push with branches: [main]`);
  } else {
    const push = triggers['push'];
    const branches = isMap(push) ? push['branches'] : undefined;
    if (isMap(push) && 'branches-ignore' in push) f.add(5, `${wf.file}: on.push uses branches-ignore, expected branches: [main]`);
    else if (branches === undefined || branches === null) f.add(5, `${wf.file}: on.push has no branches filter, expected branches: [main]`);
    else {
      const list = strList(branches) ?? [show(branches)];
      if (list.length !== 1 || list[0] !== 'main') f.add(5, `${wf.file}: on.push.branches is [${list.join(', ')}], expected [main]`);
    }
  }
  // Rule 3
  const c = wf.doc['concurrency'];
  if (c === undefined || c === null) {
    f.add(3, `${wf.file}: no workflow-level concurrency`);
  } else if (!isMap(c)) {
    f.add(3, `${wf.file}: concurrency is "${show(c)}", expected group "${STANDARD_GROUP}"`);
  } else {
    const group = show(c['group']);
    if (norm(group) !== norm(STANDARD_GROUP)) f.add(3, `${wf.file}: concurrency.group is "${group}", expected "${STANDARD_GROUP}"`);
    const cancel = show(c['cancel-in-progress']);
    if (norm(cancel) !== norm(STANDARD_CANCEL)) {
      f.add(3, `${wf.file}: concurrency.cancel-in-progress is "${cancel}", expected "${STANDARD_CANCEL}"`);
    }
  }
}

function jobsOf(doc: YamlMap): Array<[string, YamlMap]> {
  const jobs = doc['jobs'];
  if (!isMap(jobs)) return [];
  return Object.entries(jobs).filter((e): e is [string, YamlMap] => isMap(e[1]));
}

function firstPosixScript(pkg: PackageInfo | undefined): string | undefined {
  if (pkg === undefined) return undefined;
  for (const [name, body] of pkg.scripts) if (POSIX_PATTERNS.some((p) => p.test(body))) return name;
  return undefined;
}

export function evaluateRepo(org: string, input: RepoInput): RepoReport {
  const f = new Findings();
  if (input.empty) {
    for (const rule of RULES) f.notApplicable.set(rule.id, 'repository is empty');
    return assemble(input, f);
  }

  const workflows: Workflow[] = [];
  for (const file of input.workflows) {
    try {
      const parsed = parseYaml(file.content);
      if (!isMap(parsed.value)) throw new YamlError('top level is not a mapping');
      workflows.push({ file: file.path, doc: parsed.value, comments: parsed.comments, ci: isCiWorkflow(triggersOf(parsed.value)) });
      readMarkers(f, file.path, file.content);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      for (const rule of [...CI_RULES, 4]) f.add(rule, `${file.path}: cannot be parsed (${reason})`);
    }
  }

  let pkg: PackageInfo | undefined;
  if (input.packageJson !== null) {
    pkg = readPackageJson(input.packageJson);
    if (pkg === undefined) f.add(8, 'package.json: not a valid JSON object');
  }
  const testScript = pkg?.scripts.get('test');
  const hasTests = testScript !== undefined && testScript !== NPM_DEFAULT_TEST;
  const posixScript = firstPosixScript(pkg);
  const sharedPrefix = `${org.toLowerCase()}/.github/.github/workflows/node-ci.yml@`;
  const noCiPoint = 'no CI workflow (push or pull_request) in .github/workflows, but package.json defines a "test" script';
  const ciWorkflows = workflows.filter((w) => w.ci);

  if (ciWorkflows.length === 0) {
    for (const rule of CI_RULES) {
      if (hasTests) f.add(rule, noCiPoint);
      else f.notApplicable.set(rule, 'no CI workflow (push or pull_request) and no test script');
    }
  } else {
    const byPath = new Map(workflows.map((w) => [w.file, w]));
    const visit = (wf: Workflow, at: string, job: YamlMap, seen: Set<string>): void => {
      const uses = str(job['uses']);
      if (uses === undefined) {
        checkOwnJob(f, wf, at, job, posixScript, pkg);
      } else if (uses.toLowerCase().startsWith(sharedPrefix)) {
        checkSharedCaller(f, at, isMap(job['with']) ? job['with'] : {});
      } else {
        const local = uses.startsWith('./') ? byPath.get(uses.slice(2).split('@')[0] ?? '') : undefined;
        if (local !== undefined && !seen.has(local.file)) {
          for (const [id, called] of jobsOf(local.doc)) visit(local, `${local.file} jobs.${id}`, called, new Set([...seen, local.file]));
        } else {
          for (const rule of [1, 2, 6]) f.add(rule, `${at}: calls ${uses}, not the shared workflow`);
          if (posixScript !== undefined) f.add(8, `${at}: calls ${uses}, not the shared workflow`);
        }
      }
    };
    for (const wf of ciWorkflows) {
      checkWorkflowLevel(f, wf);
      for (const [id, job] of jobsOf(wf.doc)) visit(wf, `${wf.file} jobs.${id}`, job, new Set([wf.file]));
    }
    if (input.ciRunners === null) {
      if (input.visibility !== 'public') f.add(2, 'repository variable CI_RUNNERS is not set');
    } else if (input.visibility === 'public' && input.ciRunners === 'self-hosted') {
      f.add(2, 'public repository with CI_RUNNERS=self-hosted: fork pull requests can reach self-hosted runners unless the runner group excludes them');
    }
  }

  // Rule 4: every job of every workflow.
  let jobCount = 0;
  for (const wf of workflows) {
    for (const [id, job] of jobsOf(wf.doc)) {
      jobCount++;
      const at = `${wf.file} jobs.${id}`;
      const uses = str(job['uses']);
      if (uses === undefined) {
        checkTimeout(f, at, job['timeout-minutes'], wf.comments.get(`jobs.${id}.timeout-minutes`), 'timeout-minutes');
      } else if (uses.toLowerCase().startsWith(sharedPrefix)) {
        const w = isMap(job['with']) ? job['with'] : {};
        if (w['timeout-minutes'] !== undefined) {
          checkTimeout(f, at, w['timeout-minutes'], wf.comments.get(`jobs.${id}.with.timeout-minutes`), 'with.timeout-minutes');
        }
      }
    }
  }
  if (jobCount === 0 && !f.deviations.has(4)) {
    if (hasTests) f.add(4, noCiPoint);
    else f.notApplicable.set(4, 'no workflow jobs');
  }

  if (input.packageJson === null) {
    f.deviations.delete(8);
    f.excepted.delete(8);
    f.notApplicable.set(8, 'no package.json');
  }

  // Rule 7
  if (input.gitattributes === null) {
    f.add(7, '.gitattributes: missing');
  } else {
    const first = input.gitattributes.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '' && !l.startsWith('#'));
    if (first === undefined) f.add(7, '.gitattributes: has no rules, expected "* text=auto eol=lf"');
    else if (first.split(/\s+/).join(' ') !== '* text=auto eol=lf') {
      f.add(7, `.gitattributes: first rule is "${first}", expected "* text=auto eol=lf"`);
    }
  }
  return assemble(input, f);
}

function assemble(input: RepoInput, f: Findings): RepoReport {
  const rules = RULES.map(({ id, title }): RuleResult => {
    const exceptions = f.excepted.get(id) ?? [];
    const deviations = f.deviations.get(id);
    // Before manual: an invalid marker naming a manual rule must still show as a deviation.
    if (deviations !== undefined && deviations.length > 0) return { id, title, status: 'deviation', points: deviations, exceptions };
    const manual = MANUAL.get(id);
    if (manual !== undefined) return { id, title, status: 'manual', points: [manual], exceptions };
    if (exceptions.length > 0) return { id, title, status: 'exception', points: [], exceptions };
    const na = f.notApplicable.get(id);
    if (na !== undefined) return { id, title, status: 'n/a', points: [na], exceptions };
    return { id, title, status: 'ok', points: [], exceptions };
  });
  return { repo: input.name, visibility: input.visibility, compliant: rules.every((r) => r.status !== 'deviation'), rules };
}

export function exitCodeFor(reports: readonly RepoReport[]): 0 | 1 {
  return reports.every((r) => r.compliant) ? 0 : 1;
}

// ---------------------------------------------------------------------------------------------------------------------
// Output.

interface Summary { checked: number; compliant: number; deviating: number; deviationsByRule: Array<{ id: number; repos: string[] }> }

function summarize(reports: readonly RepoReport[]): Summary {
  const byRule = new Map<number, string[]>();
  for (const report of reports) {
    for (const rule of report.rules) {
      if (rule.status === 'deviation') byRule.set(rule.id, [...(byRule.get(rule.id) ?? []), report.repo]);
    }
  }
  const compliant = reports.filter((r) => r.compliant).length;
  return {
    checked: reports.length,
    compliant,
    deviating: reports.length - compliant,
    deviationsByRule: [...byRule.entries()].sort((a, b) => a[0] - b[0]).map(([id, repos]) => ({ id, repos })),
  };
}

export function formatJson(org: string, reports: readonly RepoReport[]): string {
  return `${JSON.stringify({ version: 1, org, repos: reports, summary: summarize(reports) }, null, 2)}\n`;
}

export function formatTable(org: string, reports: readonly RepoReport[]): string {
  const width = Math.max(...RULES.map((r) => r.title.length));
  const out: string[] = [];
  for (const report of reports) {
    const count = report.rules.filter((r) => r.status === 'deviation').length;
    out.push(`== ${report.repo} (${report.visibility}): ${report.compliant ? 'complies' : `${count} rule(s) deviate`}`);
    for (const rule of report.rules) {
      const head = `  ${String(rule.id).padStart(2)} ${rule.title.padEnd(width)}  ${rule.status.padEnd(9)}`;
      const [first, ...rest] = [...rule.points, ...rule.exceptions.map((e) => `${e.point} [exception: ${e.reason}]`)];
      out.push(first === undefined ? head.trimEnd() : `${head}  ${first}`);
      for (const point of rest) out.push(`${' '.repeat(head.length)}  ${point}`);
    }
    out.push('');
  }
  const s = summarize(reports);
  out.push(`Summary: ${s.checked} repositories checked in ${org}: ${s.compliant} comply, ${s.deviating} deviate.`);
  for (const { id, repos } of s.deviationsByRule) {
    const title = RULES.find((r) => r.id === id)?.title ?? '';
    out.push(`  rule ${id} (${title}): ${repos.join(', ')}`);
  }
  out.push(`Manual rules (not checked): ${[...MANUAL.keys()].join(', ')}.`);
  return `${out.join('\n')}\n`;
}
