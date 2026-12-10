// Minimal YAML reader for GitHub workflow files: block mappings and sequences, flow [..] and {..}, quoted scalars,
// block scalars and comments. Anchors, aliases, tags and multi-document streams are not supported.

export type Yaml = string | null | Yaml[] | YamlMap;
export interface YamlMap { [key: string]: Yaml }
export interface ParsedYaml {
  value: Yaml;
  /** Comment lines right above a key plus its trailing comment, by dotted key path (sequence items as `[n]`). */
  comments: Map<string, string>;
}

interface Line { no: number; indent: number; text: string; trailing: string; isComment: boolean }

export class YamlError extends Error {}

function stripTrailingComment(text: string): { text: string; comment: string } {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if ((c === '"' || c === "'") && (i === 0 || /[\s:[{,]/.test(text[i - 1] ?? ''))) {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(text[i - 1] ?? ''))) {
      return { text: text.slice(0, i).trimEnd(), comment: text.slice(i + 1).trim() };
    }
  }
  return { text: text.trimEnd(), comment: '' };
}

function tokenize(source: string): Line[] {
  const lines: Line[] = [];
  source.split(/\r?\n/).forEach((raw, index) => {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '---' || trimmed === '...') return;
    const indent = raw.length - raw.trimStart().length;
    if (trimmed.startsWith('#')) {
      lines.push({ no: index + 1, indent, text: trimmed.slice(1).trim(), trailing: '', isComment: true });
      return;
    }
    const { text, comment } = stripTrailingComment(trimmed);
    lines.push({ no: index + 1, indent, text, trailing: comment, isComment: false });
  });
  return lines;
}

/** Index of the `:` that ends a mapping key, or -1. */
function keyColon(text: string): number {
  if (text.startsWith('[') || text.startsWith('{')) return -1;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ':' && (i + 1 === text.length || text[i + 1] === ' ')) {
      return i;
    }
  }
  return -1;
}

function splitFlow(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(body.slice(start).trim());
  return parts.filter((p) => p !== '');
}

function flowDepth(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (const c of text) {
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
  }
  return depth;
}

function parseScalarOrFlow(text: string, lineNo: number): Yaml {
  const t = text.trim();
  if (t === '' || t === '~' || t === 'null') return null;
  if (t.startsWith("'")) {
    if (!t.endsWith("'") || t.length < 2) throw new YamlError(`line ${lineNo}: unterminated single-quoted scalar`);
    return t.slice(1, -1).replaceAll("''", "'");
  }
  if (t.startsWith('"')) {
    if (!t.endsWith('"') || t.length < 2) throw new YamlError(`line ${lineNo}: unterminated double-quoted scalar`);
    try {
      const decoded: unknown = JSON.parse(t);
      return typeof decoded === 'string' ? decoded : t.slice(1, -1);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith('[')) {
    if (!t.endsWith(']')) throw new YamlError(`line ${lineNo}: unterminated flow sequence`);
    return splitFlow(t.slice(1, -1)).map((part) => parseScalarOrFlow(part, lineNo));
  }
  if (t.startsWith('{')) {
    if (!t.endsWith('}')) throw new YamlError(`line ${lineNo}: unterminated flow mapping`);
    const map: YamlMap = {};
    for (const part of splitFlow(t.slice(1, -1))) {
      const colon = keyColon(part);
      if (colon < 0) map[part] = null;
      else map[unquoteKey(part.slice(0, colon))] = parseScalarOrFlow(part.slice(colon + 1), lineNo);
    }
    return map;
  }
  return t;
}

function unquoteKey(key: string): string {
  const k = key.trim();
  const parsed = parseScalarOrFlow(k, 0);
  return typeof parsed === 'string' ? parsed : k;
}

function isSeqItem(text: string): boolean {
  return text === '-' || text.startsWith('- ');
}

export function parseYaml(source: string): ParsedYaml {
  const lines = tokenize(source);
  const comments = new Map<string, string>();
  let pos = 0;
  let pending: string[] = [];

  const peek = (): Line | undefined => {
    while (pos < lines.length && lines[pos]?.isComment === true) {
      pending.push(lines[pos]?.text ?? '');
      pos++;
    }
    return lines[pos];
  };

  const parseBlock = (path: string): Yaml => {
    const line = peek();
    if (line === undefined) return null;
    return isSeqItem(line.text) ? parseSeq(line.indent, path) : parseMap(line.indent, path);
  };

  const parseValue = (rest: string, indent: number, path: string, lineNo: number, inMap: boolean): Yaml => {
    if (rest === '') {
      const next = peek();
      if (next !== undefined && next.indent > indent) return parseBlock(path);
      if (inMap && next !== undefined && next.indent === indent && isSeqItem(next.text)) return parseSeq(indent, path);
      return null;
    }
    if (/^[|>][-+0-9]*$/.test(rest)) {
      const body: string[] = [];
      while (pos < lines.length && (lines[pos]?.indent ?? 0) > indent) {
        const l = lines[pos];
        if (l !== undefined) body.push(l.isComment ? `#${l.text}` : l.text);
        pos++;
      }
      pending = [];
      return body.join(rest.startsWith('|') ? '\n' : ' ');
    }
    let text = rest;
    if (text.startsWith('[') || text.startsWith('{')) {
      while (flowDepth(text) > 0) {
        const next = peek();
        if (next === undefined || next.indent <= indent) throw new YamlError(`line ${lineNo}: unterminated flow collection`);
        text += ` ${next.text}`;
        pos++;
      }
    } else {
      for (let next = peek(); next !== undefined && next.indent > indent; next = peek()) {
        text += ` ${next.text}`;
        pos++;
      }
    }
    return parseScalarOrFlow(text, lineNo);
  };

  const parseMap = (indent: number, path: string): YamlMap => {
    const map: YamlMap = {};
    for (let line = peek(); line !== undefined; line = peek()) {
      if (line.indent < indent || (line.indent === indent && isSeqItem(line.text))) break;
      if (line.indent > indent) throw new YamlError(`line ${line.no}: unexpected indentation`);
      const colon = keyColon(line.text);
      if (colon < 0) throw new YamlError(`line ${line.no}: expected "key: value"`);
      const key = unquoteKey(line.text.slice(0, colon));
      const keyPath = path === '' ? key : `${path}.${key}`;
      const comment = [...pending, line.trailing].filter((c) => c !== '').join(' ');
      pending = [];
      if (comment !== '') comments.set(keyPath, comment);
      pos++;
      map[key] = parseValue(line.text.slice(colon + 1).trim(), indent, keyPath, line.no, true);
    }
    return map;
  };

  const parseSeq = (indent: number, path: string): Yaml[] => {
    const items: Yaml[] = [];
    for (let line = peek(); line !== undefined; line = peek()) {
      if (line.indent < indent || (line.indent === indent && !isSeqItem(line.text))) break;
      if (line.indent > indent) throw new YamlError(`line ${line.no}: unexpected indentation`);
      const itemPath = `${path}[${items.length}]`;
      const item = line.text.slice(1).trimStart();
      pending = [];
      if (item === '') {
        pos++;
        const next = peek();
        items.push(next !== undefined && next.indent > indent ? parseBlock(itemPath) : null);
        continue;
      }
      const column = indent + (line.text.length - item.length);
      if (isSeqItem(item) || keyColon(item) >= 0) {
        // Re-read the rest of this line as the first line of a nested collection at its own column.
        lines[pos] = { ...line, indent: column, text: item };
        items.push(isSeqItem(item) ? parseSeq(column, itemPath) : parseMap(column, itemPath));
      } else {
        pos++;
        items.push(parseValue(item, indent, itemPath, line.no, false));
      }
    }
    return items;
  };

  const value = parseBlock('');
  const leftover = peek();
  if (leftover !== undefined) throw new YamlError(`line ${leftover.no}: unexpected content`);
  return { value, comments };
}
