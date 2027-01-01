import fs from 'node:fs';

export interface JsonFieldRef {
  model: string;
  field: string;
}

export interface AnnotationLine {
  /** Text after stripping `///` and one optional space. */
  text: string;
  /** 1-based line number within the annotation (the `@mc` line is 1). */
  line: number;
}

export interface ExtractedAnnotation extends JsonFieldRef {
  /** Prisma type token as written, e.g. `Json`, `Json[]`, `String`. */
  prismaType: string;
  lines: AnnotationLine[];
}

const SCALARS = new Set(['string', 'number', 'boolean']);
const DIRECTIVES = new Set(['@mc', '@modelcore']);
const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const MODEL_HEADER_RE = /^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/;
const FIELD_LINE_RE =
  /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*(?:\[\])?)\??(?:\s|$)/;

// ---------------------------------------------------------------------------
// Schema source scanning
// ---------------------------------------------------------------------------

function isGlobalName(name: string): boolean {
  const c = name.charAt(0);
  return c >= 'A' && c <= 'Z';
}

/** Net `{` / `}` count on one line, ignoring quoted strings and `//` comments. */
function braceDelta(line: string): number {
  let delta = 0;
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '/' && line.charAt(i + 1) === '/') break;
    else if (ch === '{') delta++;
    else if (ch === '}') delta--;
  }
  return delta;
}

interface PendingDoc {
  /** Stripped doc text (after `///` + one optional space), per line. */
  texts: string[];
}

/**
 * Scan Prisma schema source for `@mc` / `@modelcore` doc-comment blocks
 * directly above model fields. DMMF `documentation` is deliberately not
 * used: Prisma strips leading whitespace from it, destroying indentation.
 */
export function extractAnnotations(schemaSource: string): ExtractedAnnotation[] {
  const lines = schemaSource.split(/\r\n|\r|\n/);
  const result: ExtractedAnnotation[] = [];

  let modelName: string | null = null;
  let braceDepth = 0;
  let pending: PendingDoc | null = null;

  const takePending = (): PendingDoc | null => {
    const p = pending;
    pending = null;
    return p;
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    const dedented = raw.trimStart();

    if (modelName === null) {
      const header = MODEL_HEADER_RE.exec(trimmed);
      if (header) {
        modelName = header[1];
        braceDepth = 1;
        pending = null;
      }
      continue;
    }

    if (dedented.startsWith('///')) {
      let text = dedented.slice(3);
      if (text.startsWith(' ')) text = text.slice(1);
      if (pending === null) pending = { texts: [] };
      pending.texts.push(text);
      continue;
    }

    // Any non-doc line ends the pending doc run.
    const doc = takePending();

    if (trimmed === '') continue; // blank line: doc no longer sits above a field
    if (trimmed.startsWith('//')) continue;

    const braces = braceDelta(trimmed);
    if (braces !== 0) {
      braceDepth += braces;
      if (braceDepth <= 0) {
        modelName = null;
        pending = null;
        continue;
      }
    }

    if (trimmed.startsWith('@@')) continue;
    if (doc === null) continue;

    const fieldMatch = FIELD_LINE_RE.exec(trimmed);
    if (!fieldMatch) continue;

    const directiveIndex = doc.texts.findIndex((t) => DIRECTIVES.has(t.trim()));
    if (directiveIndex === -1) continue;

    const annotationLines = doc.texts
      .slice(directiveIndex)
      .map((text, i) => ({ text, line: i + 1 }));

    result.push({
      model: modelName,
      field: fieldMatch[1],
      prismaType: fieldMatch[2],
      lines: annotationLines,
    });
  }

  return result;
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

type Constraint =
  | { kind: 'range'; min?: number; max?: number }
  | { kind: 'enum'; values: Array<string | number> };

type TypeExpr =
  | { kind: 'scalar'; scalar: string; constraint?: Constraint; line: number }
  | { kind: 'named'; name: string; line: number }
  | { kind: 'array'; item: TypeExpr; line: number };

interface Entry {
  key: string;
  optional: boolean;
  line: number;
  type?: TypeExpr;
  /** Nested inline object entries when no type is written. */
  entries?: Entry[];
}

type RootForm =
  | { kind: 'object'; entries: Entry[]; line: number }
  | { kind: 'array'; type: TypeExpr; line: number }
  | { kind: 'type'; type: TypeExpr; line: number };

interface Definition {
  name: string;
  global: boolean;
  body: RootForm;
  line: number;
}

interface ParsedAnnotation {
  defines: Definition[];
  root: RootForm;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function fail(
  fieldKey: string,
  message: string,
  opts: { path?: string[]; line?: number } = {},
): never {
  const at = opts.path && opts.path.length > 0 ? ` at ${opts.path.join('.')}` : '';
  const line = opts.line !== undefined ? ` (annotation line ${opts.line})` : '';
  throw new Error(`Json field "${fieldKey}": ${message}${at}${line}`);
}

// ---------------------------------------------------------------------------
// Lexical helpers
// ---------------------------------------------------------------------------

/** Parse a JSON string token starting at `start` (which must be `"`). */
function scanJsonString(
  s: string,
  start: number,
  fieldKey: string,
  line: number,
  path: string[],
): { value: string; end: number } {
  let i = start + 1;
  while (i < s.length) {
    const ch = s.charAt(i);
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      const token = s.slice(start, i + 1);
      try {
        return { value: JSON.parse(token) as string, end: i + 1 };
      } catch {
        fail(fieldKey, `invalid string literal ${token}`, { path, line });
      }
    }
    i++;
  }
  fail(fieldKey, 'unterminated string literal', { path, line });
}

/** Split on `sep` occurring outside JSON strings. */
function splitOutsideStrings(s: string, sep: string): string[] {
  const parts: string[] = [];
  let inString = false;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (s.startsWith(sep, i)) {
      parts.push(s.slice(start, i));
      start = i + sep.length;
      i += sep.length - 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

function hasOutsideStrings(s: string, needle: string): boolean {
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (s.startsWith(needle, i)) return true;
  }
  return false;
}

function parseNumberToken(
  token: string,
  fieldKey: string,
  line: number,
  path: string[],
  what: string,
): number {
  const t = token.trim();
  if (!JSON_NUMBER.test(t)) {
    fail(fieldKey, `invalid ${what} "${t}" (expected a finite JSON number)`, { path, line });
  }
  const value = Number(t);
  if (!Number.isFinite(value)) {
    fail(fieldKey, `invalid ${what} "${t}" (expected a finite JSON number)`, { path, line });
  }
  return value;
}

// ---------------------------------------------------------------------------
// Type expression parsing (within a single logical line)
// ---------------------------------------------------------------------------

class TypeParser {
  private pos = 0;

  constructor(
    private readonly src: string,
    private readonly fieldKey: string,
    private readonly line: number,
    private readonly path: string[],
    /** True inside an `@mc.define` body: named types are forbidden. */
    private readonly closed: boolean,
  ) {}

  parseType(): TypeExpr {
    let expr = this.parsePrimary();
    for (;;) {
      this.skipSpaces();
      if (this.src.startsWith('[]', this.pos)) {
        this.pos += 2;
        expr = { kind: 'array', item: expr, line: this.line };
      } else if (this.src.charAt(this.pos) === '[') {
        fail(this.fieldKey, 'expected "]" in array type', { path: this.path, line: this.line });
      } else {
        break;
      }
    }
    return expr;
  }

  expectEnd(): void {
    this.skipSpaces();
    if (this.pos < this.src.length) {
      const rest = this.src.slice(this.pos).trim();
      fail(
        this.fieldKey,
        `unexpected token "${rest.split(/\s+/)[0]}" after type`,
        { path: this.path, line: this.line },
      );
    }
  }

  private skipSpaces(): void {
    while (this.pos < this.src.length && this.src.charAt(this.pos) === ' ') this.pos++;
  }

  private parsePrimary(): TypeExpr {
    this.skipSpaces();
    const rest = this.src.slice(this.pos);
    if (rest.startsWith('"')) {
      fail(this.fieldKey, 'expected a type, found a string literal', {
        path: this.path,
        line: this.line,
      });
    }
    const m = IDENTIFIER_RE.exec(rest);
    if (!m) {
      fail(this.fieldKey, `expected a type, found "${rest.trim() || '(nothing)'}"`, {
        path: this.path,
        line: this.line,
      });
    }
    const word = m[0];
    this.pos += word.length;

    if (SCALARS.has(word)) {
      this.skipSpaces();
      let constraint: Constraint | undefined;
      if (this.src.charAt(this.pos) === '(') {
        if (word === 'boolean') {
          fail(this.fieldKey, 'constraints are not supported on boolean', {
            path: this.path,
            line: this.line,
          });
        }
        constraint = this.parseConstraint(word);
      }
      return { kind: 'scalar', scalar: word, constraint, line: this.line };
    }

    // Named type.
    if (this.closed) {
      fail(
        this.fieldKey,
        `named type "${word}" is not allowed inside a definition`,
        { path: this.path, line: this.line },
      );
    }
    if (!NAME_RE.test(word)) {
      fail(
        this.fieldKey,
        `invalid named type "${word}" (names start with a letter)`,
        { path: this.path, line: this.line },
      );
    }
    this.skipSpaces();
    if (this.src.charAt(this.pos) === '(') {
      fail(
        this.fieldKey,
        `constraints do not apply to named type "${word}"`,
        { path: this.path, line: this.line },
      );
    }
    return { kind: 'named', name: word, line: this.line };
  }

  private parseConstraint(scalar: string): Constraint {
    // this.pos is at '('
    let inString = false;
    let end = -1;
    for (let i = this.pos + 1; i < this.src.length; i++) {
      const ch = this.src.charAt(i);
      if (inString) {
        if (ch === '\\') i++;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === ')') {
        end = i;
        break;
      }
    }
    if (end === -1) {
      fail(this.fieldKey, 'unterminated constraint (missing ")")', {
        path: this.path,
        line: this.line,
      });
    }
    const inner = this.src.slice(this.pos + 1, end);
    this.pos = end + 1;

    const trimmed = inner.trim();
    if (trimmed === '') {
      fail(this.fieldKey, 'empty constraint ()', { path: this.path, line: this.line });
    }

    const isRange = hasOutsideStrings(inner, '..');
    const commaParts = splitOutsideStrings(inner, ',');
    const hasComma = commaParts.length > 1;

    if (isRange && hasComma) {
      fail(this.fieldKey, 'a constraint cannot mix a range and an enum list', {
        path: this.path,
        line: this.line,
      });
    }

    if (isRange) {
      const parts = splitOutsideStrings(inner, '..');
      if (parts.length !== 2) {
        fail(this.fieldKey, `invalid range "(${inner})"`, { path: this.path, line: this.line });
      }
      const [loRaw, hiRaw] = [parts[0].trim(), parts[1].trim()];
      if (loRaw === '' && hiRaw === '') {
        fail(this.fieldKey, 'range (..) must have at least one bound', {
          path: this.path,
          line: this.line,
        });
      }
      const checkLengthBound = (v: number): void => {
        if (!Number.isInteger(v) || v < 0) {
          fail(
            this.fieldKey,
            `string length bounds must be non-negative integers, got ${v}`,
            { path: this.path, line: this.line },
          );
        }
      };
      const lo = loRaw === '' ? undefined : parseNumberToken(loRaw, this.fieldKey, this.line, this.path, 'range bound');
      const hi = hiRaw === '' ? undefined : parseNumberToken(hiRaw, this.fieldKey, this.line, this.path, 'range bound');
      if (scalar === 'string') {
        if (lo !== undefined) checkLengthBound(lo);
        if (hi !== undefined) checkLengthBound(hi);
      }
      if (lo !== undefined && hi !== undefined && lo > hi) {
        fail(
          this.fieldKey,
          `range minimum ${lo} cannot exceed maximum ${hi}`,
          { path: this.path, line: this.line },
        );
      }
      const range: Extract<Constraint, { kind: 'range' }> = { kind: 'range' };
      if (lo !== undefined) range.min = lo;
      if (hi !== undefined) range.max = hi;
      return range;
    }

    // Enum list.
    const literals = commaParts.map((p) => p.trim());
    const values: Array<string | number> = [];
    const seen = new Set<string>();
    for (const lit of literals) {
      if (lit === '') {
        fail(this.fieldKey, 'empty enum literal in constraint', {
          path: this.path,
          line: this.line,
        });
      }
      let value: string | number;
      if (lit.startsWith('"')) {
        const scanned = scanJsonString(lit, 0, this.fieldKey, this.line, this.path);
        if (lit.slice(scanned.end).trim() !== '') {
          fail(this.fieldKey, `invalid enum literal "${lit}"`, {
            path: this.path,
            line: this.line,
          });
        }
        if (scalar !== 'string') {
          fail(
            this.fieldKey,
            `enum values must match type "${scalar}", got string "${scanned.value}"`,
            { path: this.path, line: this.line },
          );
        }
        value = scanned.value;
      } else {
        const num = parseNumberToken(lit, this.fieldKey, this.line, this.path, 'enum literal');
        if (scalar !== 'number') {
          fail(
            this.fieldKey,
            `enum values must match type "${scalar}", got number ${num}`,
            { path: this.path, line: this.line },
          );
        }
        value = num;
      }
      const marker = `${typeof value}:${String(value)}`;
      if (seen.has(marker)) {
        fail(this.fieldKey, `duplicate enum literal ${JSON.stringify(value)}`, {
          path: this.path,
          line: this.line,
        });
      }
      seen.add(marker);
      values.push(value);
    }
    return { kind: 'enum', values };
  }
}

function parseTypeText(
  text: string,
  fieldKey: string,
  line: number,
  path: string[],
  closed: boolean,
): TypeExpr {
  const parser = new TypeParser(text, fieldKey, line, path, closed);
  const expr = parser.parseType();
  parser.expectEnd();
  return expr;
}

// ---------------------------------------------------------------------------
// Annotation parser (line oriented, indentation sensitive)
// ---------------------------------------------------------------------------

interface LogicalLine {
  indent: number;
  content: string;
  line: number;
}

class AnnotationParser {
  private lines: LogicalLine[];
  private idx = 0;

  constructor(
    annotationLines: AnnotationLine[],
    private readonly fieldKey: string,
  ) {
    const directive = annotationLines[0];
    if (!directive || !DIRECTIVES.has(directive.text.trim())) {
      fail(fieldKey, 'annotation must start with @mc', { line: directive?.line ?? 1 });
    }

    const duplicate = annotationLines
      .slice(1)
      .find((l) => DIRECTIVES.has(l.text.trim()));
    if (duplicate) {
      fail(fieldKey, 'multiple @mc directives in one annotation', { line: duplicate.line });
    }

    this.lines = [];
    for (const l of annotationLines.slice(1)) {
      const raw = l.text;
      if (raw.trim() === '') continue; // blank lines are ignored
      let lead = 0;
      while (lead < raw.length && (raw.charAt(lead) === ' ' || raw.charAt(lead) === '\t')) {
        lead++;
      }
      const leading = raw.slice(0, lead);
      if (leading.includes('\t')) {
        fail(fieldKey, 'tabs are not allowed for indentation', { line: l.line });
      }
      const content = raw.slice(lead).trimEnd();
      this.lines.push({ indent: lead, content, line: l.line });
    }
  }

  parse(): ParsedAnnotation {
    const defines: Definition[] = [];
    const localNames = new Set<string>();
    let root: RootForm | null = null;

    while (this.idx < this.lines.length) {
      const current = this.lines[this.idx];
      if (current.indent !== 0) {
        fail(this.fieldKey, 'unexpected indentation', { line: current.line });
      }
      const content = current.content;

      if (/^@mc\.define(?:\s|$)/.test(content)) {
        if (root !== null) {
          fail(this.fieldKey, '@mc.define must appear before the root form', {
            line: current.line,
          });
        }
        const m = /^@mc\.define\s+(\S+)\s*$/.exec(content);
        if (!m) {
          fail(this.fieldKey, 'malformed @mc.define (expected "@mc.define <name>")', {
            line: current.line,
          });
        }
        const name = m[1];
        if (!NAME_RE.test(name)) {
          fail(
            this.fieldKey,
            `invalid definition name "${name}" (names start with a letter)`,
            { line: current.line },
          );
        }
        if (SCALARS.has(name)) {
          fail(this.fieldKey, `definition name "${name}" is reserved`, { line: current.line });
        }
        const global = isGlobalName(name);
        if (!global && localNames.has(name)) {
          fail(this.fieldKey, `duplicate definition "${name}" in this annotation`, {
            line: current.line,
          });
        }
        this.idx++;
        const body = this.parseRootForm(true, current.line);
        const def: Definition = { name, global, body, line: current.line };
        defines.push(def);
        if (!global) localNames.add(name);
        continue;
      }

      if (/^@mc(?:\s|$)/.test(content) || /^@modelcore(?:\s|$)/.test(content)) {
        fail(this.fieldKey, 'multiple @mc directives in one annotation', {
          line: current.line,
        });
      }

      if (root !== null) {
        fail(
          this.fieldKey,
          'multiple root forms (exactly one root form is required)',
          { line: current.line },
        );
      }
      root = this.parseRootForm(false, current.line);
    }

    if (root === null) {
      if (defines.length === 1) {
        root = defines[0].body;
      } else if (defines.length > 1) {
        fail(
          this.fieldKey,
          'multiple definitions with no root selector (the field root is ambiguous)',
          { line: 1 },
        );
      } else {
        fail(this.fieldKey, 'annotation has no root form', { line: 1 });
      }
    }

    return { defines, root: root as RootForm };
  }

  /** Parse a root form starting at the current line (indent 0). */
  private parseRootForm(closed: boolean, startedAtLine: number): RootForm {
    const current = this.lines[this.idx];
    if (!current || current.indent !== 0) {
      fail(this.fieldKey, 'expected a root form (keys:, values:, or a type)', {
        line: current?.line ?? startedAtLine,
      });
    }
    const { content, line } = current;

    if (/^keys\s*:/.test(content)) {
      if (/^keys\s*:\s*\{\s*\}\s*$/.test(content)) {
        this.idx++;
        return { kind: 'object', entries: [], line };
      }
      if (!/^keys\s*:\s*$/.test(content)) {
        fail(this.fieldKey, 'expected "keys:" followed by indented entries, or "keys: {}"', {
          line,
        });
      }
      this.idx++;
      const next = this.lines[this.idx];
      if (!next || next.indent === 0) {
        fail(this.fieldKey, 'expected indented entries under "keys:"', { line });
      }
      const entries = this.parseEntryBlock(closed, []);
      return { kind: 'object', entries, line };
    }

    if (/^values\s*:/.test(content)) {
      const rest = content.replace(/^values\s*:/, '').trim();
      if (rest === '') {
        fail(this.fieldKey, '"values:" must be followed by a type', { line });
      }
      this.idx++;
      const type = parseTypeText(rest, this.fieldKey, line, [], closed);
      return { kind: 'array', type, line };
    }

    if (content.startsWith('@')) {
      fail(this.fieldKey, `unknown directive "${content.split(/\s+/)[0]}"`, { line });
    }

    this.idx++;
    const type = parseTypeText(content, this.fieldKey, line, [], closed);
    return { kind: 'type', type, line };
  }

  /**
   * Parse entries at the block's own indentation. The block level is the
   * indentation of its first entry; it must be greater than the parent's.
   * Consumes lines while entries sit exactly at that level.
   */
  private parseEntryBlock(closed: boolean, parentPath: string[]): Entry[] {
    const first = this.lines[this.idx];
    if (!first) {
      fail(this.fieldKey, 'expected indented entries', { path: parentPath });
    }
    const level = first.indent;
    const entries: Entry[] = [];
    const seen = new Set<string>();

    while (this.idx < this.lines.length) {
      const current = this.lines[this.idx];
      if (current.indent < level) break;
      if (current.indent > level) {
        fail(
          this.fieldKey,
          'misaligned indentation (dedent must return to an existing level)',
          { path: parentPath, line: current.line },
        );
      }
      const entry = this.parseEntry(closed, level, parentPath);
      if (seen.has(entry.key)) {
        fail(this.fieldKey, `duplicate key "${entry.key}"`, {
          path: parentPath.concat(entry.key),
          line: entry.line,
        });
      }
      seen.add(entry.key);
      entries.push(entry);
    }

    return entries;
  }

  private parseEntry(closed: boolean, level: number, parentPath: string[]): Entry {
    const current = this.lines[this.idx];
    const { content, line } = current;
    let pos = 0;

    let key: string;
    if (content.startsWith('"')) {
      const scanned = scanJsonString(content, 0, this.fieldKey, line, parentPath);
      key = scanned.value;
      pos = scanned.end;
    } else {
      const m = IDENTIFIER_RE.exec(content);
      if (!m) {
        fail(this.fieldKey, `expected an entry key, found "${content}"`, {
          path: parentPath,
          line,
        });
      }
      key = m[0];
      pos = m[0].length;
    }

    const entryPath = parentPath.concat(key);
    const skipSpaces = (): void => {
      while (content.charAt(pos) === ' ') pos++;
    };
    skipSpaces();

    let optional = false;
    if (content.charAt(pos) === '?') {
      optional = true;
      pos++;
      skipSpaces();
    }

    if (content.charAt(pos) !== ':') {
      fail(this.fieldKey, `expected ":" after key "${key}"`, { path: entryPath, line });
    }
    pos++;

    const rest = content.slice(pos).trim();
    this.idx++;

    if (rest === '') {
      const next = this.lines[this.idx];
      if (!next || next.indent <= level) {
        fail(
          this.fieldKey,
          `entry "${key}" has no type and no nested entries`,
          { path: entryPath, line },
        );
      }
      const entries = this.parseEntryBlock(closed, entryPath);
      return { key, optional, line, entries };
    }

    const type = parseTypeText(rest, this.fieldKey, line, entryPath, closed);
    return { key, optional, line, type };
  }
}

// ---------------------------------------------------------------------------
// Compilation to ModelCore config fragments
// ---------------------------------------------------------------------------

interface CompileContext {
  fieldKey: string;
  /** Local definitions of the annotation being compiled. */
  locals: Map<string, Definition>;
  /** Schema-global definitions. */
  globals: Map<string, { definition: Definition; owner: string }>;
  allNames: Set<string>;
}

function lookupNamed(
  name: string,
  ctx: CompileContext,
  line: number,
  path: string[],
): { definition: Definition } {
  if (isGlobalName(name)) {
    const hit = ctx.globals.get(name);
    if (hit) return hit;
  } else {
    const hit = ctx.locals.get(name);
    if (hit) return { definition: hit };
  }

  const scopeHint = isGlobalName(name)
    ? 'uppercase names are schema-global'
    : 'lowercase names are local to this annotation';
  let near: string | undefined;
  for (const candidate of ctx.allNames) {
    if (candidate.toLowerCase() === name.toLowerCase() && candidate !== name) {
      near = candidate;
      break;
    }
  }
  const suggestion = near ? `; did you mean "${near}"? case determines scope` : '';
  fail(
    ctx.fieldKey,
    `undefined named type "${name}" (${scopeHint})${suggestion}`,
    { path, line },
  );
}

function compileConstraint(c: Constraint): string[] {
  if (c.kind === 'range') {
    const parts: string[] = [];
    if (c.min !== undefined) parts.push(`min: ${JSON.stringify(c.min)}`);
    if (c.max !== undefined) parts.push(`max: ${JSON.stringify(c.max)}`);
    return parts;
  }
  return [`enum: ${JSON.stringify(c.values)}`];
}

function compileType(expr: TypeExpr, ctx: CompileContext, path: string[]): string {
  switch (expr.kind) {
    case 'array':
      return `type: Array, values: { ${compileType(expr.item, ctx, path)} }`;
    case 'named': {
      const { definition } = lookupNamed(expr.name, ctx, expr.line, path);
      return compileRoot(definition.body, ctx, path);
    }
    case 'scalar': {
      const mcType =
        expr.scalar === 'string' ? 'String' : expr.scalar === 'number' ? 'Number' : 'Boolean';
      const parts = [`type: ${mcType}`];
      if (expr.constraint) parts.push(...compileConstraint(expr.constraint));
      return parts.join(', ');
    }
  }
}

function compileEntries(entries: Entry[], ctx: CompileContext, path: string[]): string {
  const parts = entries.map((entry) => {
    const entryPath = path.concat(entry.key);
    let inner: string;
    if (entry.entries) {
      inner = `type: Object, keys: ${compileEntries(entry.entries, ctx, entryPath)}`;
    } else {
      inner = compileType(entry.type as TypeExpr, ctx, entryPath);
    }
    if (entry.optional) inner = `${inner}, optional: true`;
    return `${JSON.stringify(entry.key)}: { ${inner} }`;
  });
  return parts.length > 0 ? `{ ${parts.join(', ')} }` : '{}';
}

function compileRoot(root: RootForm, ctx: CompileContext, path: string[]): string {
  switch (root.kind) {
    case 'object':
      return `type: Object, keys: ${compileEntries(root.entries, ctx, path)}`;
    case 'array':
      return `type: Array, values: { ${compileType(root.type, ctx, path)} }`;
    case 'type':
      return compileType(root.type, ctx, path);
  }
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Compile every `@mc` annotation in a Prisma schema source to a ModelCore
 * config fragment per Json field.
 *
 * `jsonFields` lists the schema's Json fields (from DMMF). Annotations on
 * fields not in that list, and Json fields without annotations, are errors.
 * Returns model name -> field name -> fragment.
 */
export function compileAnnotations(
  schemaSource: string,
  jsonFields: JsonFieldRef[],
): Map<string, Map<string, string>> {
  const extracted = extractAnnotations(schemaSource);
  const jsonSet = new Set(jsonFields.map((f) => `${f.model}.${f.field}`));

  const byKey = new Map<string, ExtractedAnnotation>();
  for (const ann of extracted) {
    const fieldKey = `${ann.model}.${ann.field}`;
    if (!jsonSet.has(fieldKey)) {
      fail(
        fieldKey,
        `@mc annotation on non-Json field "${fieldKey}" (${ann.prismaType})`,
        { line: 1 },
      );
    }
    if (byKey.has(fieldKey)) {
      fail(fieldKey, 'multiple @mc annotations on one field', { line: 1 });
    }
    byKey.set(fieldKey, ann);
  }

  for (const f of jsonFields) {
    const fieldKey = `${f.model}.${f.field}`;
    if (!byKey.has(fieldKey)) {
      fail(fieldKey, 'no @mc annotation');
    }
  }

  // Pass 1: parse every annotation and collect definitions.
  interface ParsedField {
    ref: JsonFieldRef;
    parsed: ParsedAnnotation;
    locals: Map<string, Definition>;
  }
  const parsedFields: ParsedField[] = [];
  const globals = new Map<string, { definition: Definition; owner: string }>();
  const allNames = new Set<string>();

  for (const f of jsonFields) {
    const fieldKey = `${f.model}.${f.field}`;
    const ann = byKey.get(fieldKey) as ExtractedAnnotation;
    const parsed = new AnnotationParser(ann.lines, fieldKey).parse();
    const locals = new Map<string, Definition>();

    for (const def of parsed.defines) {
      allNames.add(def.name);
      if (def.global) {
        const existing = globals.get(def.name);
        if (existing) {
          fail(
            fieldKey,
            `duplicate global definition "${def.name}" (already defined by "${existing.owner}")`,
            { line: def.line },
          );
        }
        globals.set(def.name, { definition: def, owner: fieldKey });
      } else {
        locals.set(def.name, def);
      }
    }

    parsedFields.push({ ref: f, parsed, locals });
  }

  // Pass 2: compile each field root, inlining named shapes.
  const result = new Map<string, Map<string, string>>();
  for (const { ref, parsed, locals } of parsedFields) {
    const fieldKey = `${ref.model}.${ref.field}`;
    const ctx: CompileContext = {
      fieldKey,
      locals,
      globals,
      allNames,
    };
    const fragment = compileRoot(parsed.root, ctx, []);

    let modelMap = result.get(ref.model);
    if (!modelMap) {
      modelMap = new Map<string, string>();
      result.set(ref.model, modelMap);
    }
    modelMap.set(ref.field, fragment);
  }

  return result;
}

/** Compile annotations from a schema file on disk. */
export function compileAnnotationsFromFile(
  schemaPath: string,
  jsonFields: JsonFieldRef[],
): Map<string, Map<string, string>> {
  let source: string;
  try {
    source = fs.readFileSync(schemaPath, 'utf-8');
  } catch (e) {
    throw new Error(
      `Failed to read Prisma schema at ${schemaPath} for @mc annotations: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  return compileAnnotations(source, jsonFields);
}
