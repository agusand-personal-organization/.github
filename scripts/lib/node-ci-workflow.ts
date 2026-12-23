// Reads .github/workflows/node-ci.yml for its tests: jobs, steps and the node scripts embedded in them.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseYaml, type Yaml, type YamlMap } from './yaml.ts';

export const WORKFLOW = readFileSync(new URL('../../.github/workflows/node-ci.yml', import.meta.url), 'utf8');

export function isMap(v: Yaml | undefined): v is YamlMap {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function mapAt(map: YamlMap, key: string): YamlMap {
  const value = map[key];
  assert.ok(isMap(value), `${key} is not a mapping`);
  return value;
}

export function workflow(): YamlMap {
  const doc = parseYaml(WORKFLOW).value;
  assert.ok(isMap(doc), 'the workflow is not a mapping');
  return doc;
}

export function job(id: string): YamlMap {
  return mapAt(mapAt(workflow(), 'jobs'), id);
}

export function steps(jobId = 'verify'): YamlMap[] {
  const list = job(jobId)['steps'];
  assert.ok(Array.isArray(list), `jobs.${jobId}.steps is not a list`);
  return list.filter(isMap);
}

export function step(name: string, jobId = 'verify'): YamlMap {
  const found = steps(jobId).find((s) => s['name'] === name);
  assert.ok(found, `no step named ${name}`);
  return found;
}

export function field(map: YamlMap, key: string): string {
  const value = map[key];
  assert.equal(typeof value, 'string', `${key} is not a string`);
  return String(value);
}

export function envOf(s: YamlMap): YamlMap {
  return mapAt(s, 'env');
}

/** The node script of a step's `node --input-type=module <<'NODE'` heredoc. */
export function heredoc(s: YamlMap): string {
  const run = field(s, 'run');
  const start = run.indexOf("<<'NODE'\n");
  const end = run.lastIndexOf('\nNODE');
  assert.ok(start >= 0 && end > start, 'run has no NODE heredoc');
  return run.slice(start + "<<'NODE'\n".length, end);
}
