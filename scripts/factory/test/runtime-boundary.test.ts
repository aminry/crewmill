// Architectural boundary guard (issue 102): no module outside the Paseo
// runtime (`scripts/factory/runtime/paseo.ts`) runs the `paseo` CLI. Every
// factory read and write of sessions and workspaces goes through the
// AgentRuntime interface, so another runtime can stand in for Paseo.
//
// TypeScript is scanned with its own parser: a call that names `paseo` as the
// command (`run('paseo', args)`, `json(run, 'paseo', args)`,
// `spawnSync('paseo', ...)`), a shell string that starts with `paseo` given to
// an exec call. Comparing a command to 'paseo' (a runner wrapper) or naming
// the runtime kind is not running it.
// Shell scripts are scanned for `paseo <verb>` in command position; Paseo's
// own session hook is the one exception.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

const SCRIPTS_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SKIP_DIRS = new Set(['test', 'node_modules', 'example-project']);

/** The one module that runs `paseo`. */
const PASEO_RUNTIME = 'factory/runtime/paseo.ts';

/**
 * Shell scripts that run `paseo` themselves, each with why it is not a
 * factory module: it runs only inside a Paseo session.
 */
const SHELL_EXCEPTIONS = new Map([
  [
    'factory/hooks/compact-reorient.sh',
    "Paseo's own session hook: it runs only when PASEO_AGENT_ID is set, inside a Paseo session",
  ],
]);

const EXEC_CALLS = new Set([
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'spawn',
  'spawnSync',
]);

function walk(dir: string, suffix: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, suffix));
    else if (entry.isFile() && entry.name.endsWith(suffix)) files.push(full);
  }
  return files.sort();
}

const textOf = (node: ts.Node): string | undefined =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : undefined;

/** The text a string expression starts with: a literal's, a template's head, or a sum's first part. */
function leadingText(node: ts.Node): string | undefined {
  if (ts.isTemplateExpression(node)) return node.head.text;
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken
  )
    return leadingText(node.left);
  if (ts.isParenthesizedExpression(node)) return leadingText(node.expression);
  return textOf(node);
}

function calleeName(call: ts.CallExpression | ts.NewExpression) {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

/** Where a TypeScript source runs `paseo`: one line per call. */
function paseoCalls(rel: string, source: string): string[] {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const at = (node: ts.Node, what: string) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    found.push(`${rel}:${line + 1}: ${what}`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const args = node.arguments ?? [];
      const exec = EXEC_CALLS.has(calleeName(node) ?? '');
      for (const arg of args) {
        const text = textOf(arg);
        if (text === 'paseo' && (exec || args.length >= 2))
          at(node, `runs paseo: ${node.getText(file).split('\n')[0]}`);
        else if (exec && /^\s*paseo\s/.test(leadingText(arg) ?? ''))
          at(
            node,
            `runs a paseo shell command: ${arg.getText(file).slice(0, 60)}`,
          );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Where a shell script runs `paseo <verb>` in command position, comments left out. */
function shellPaseoCalls(rel: string, source: string): string[] {
  return source.split('\n').flatMap((line, index) => {
    const code = line.replace(/(^|\s)#.*$/, '');
    return /(^|[;&|(`]|\$\(|\bthen|\bdo|\belse)\s*paseo\s+[a-z-]/.test(code)
      ? [`${rel}:${index + 1}: runs paseo: ${line.trim()}`]
      : [];
  });
}

describe('the Paseo runtime boundary', () => {
  const tsFiles = walk(SCRIPTS_ROOT, '.ts');
  const shFiles = walk(SCRIPTS_ROOT, '.sh');

  test('no TypeScript module outside the Paseo runtime runs paseo', () => {
    const violations = tsFiles.flatMap((file) => {
      const rel = relative(SCRIPTS_ROOT, file);
      return rel === PASEO_RUNTIME
        ? []
        : paseoCalls(rel, readFileSync(file, 'utf8'));
    });
    expect(violations).toEqual([]);
  });

  test('the Paseo runtime itself runs paseo, so the scan finds real calls', () => {
    const calls = paseoCalls(
      PASEO_RUNTIME,
      readFileSync(join(SCRIPTS_ROOT, PASEO_RUNTIME), 'utf8'),
    );
    // Every read and write: list, inspect, logs, usage, projects, schedules,
    // workspace list, create and archive, providers, start, send, archive,
    // resume, wait and the setup probe's three.
    expect(calls.length).toBeGreaterThanOrEqual(15);
  });

  test('no shell script runs paseo, but for the documented exceptions', () => {
    const violations = shFiles.flatMap((file) => {
      const rel = relative(SCRIPTS_ROOT, file);
      return SHELL_EXCEPTIONS.has(rel)
        ? []
        : shellPaseoCalls(rel, readFileSync(file, 'utf8'));
    });
    expect(violations).toEqual([]);
    for (const rel of SHELL_EXCEPTIONS.keys())
      expect(
        shellPaseoCalls(rel, readFileSync(join(SCRIPTS_ROOT, rel), 'utf8')),
        `stale exception: ${rel}`,
      ).not.toEqual([]);
  });

  test('the scan catches each way of running paseo and leaves comparisons alone', () => {
    const caught = (source: string) => paseoCalls('x.ts', source);
    expect(caught(`deps.run('paseo', ['send', id, 'hi']);`)).toHaveLength(1);
    expect(
      caught(`json<Workspace>(deps.run, 'paseo', [\n  'workspace',\n]);`),
    ).toHaveLength(1);
    expect(caught('spawnSync(`paseo`, args);')).toHaveLength(1);
    expect(caught(`spawn('paseo');`)).toHaveLength(1);
    expect(caught(`execSync('paseo archive ' + id);`)).toHaveLength(1);
    expect(caught('execSync(`paseo send ${id} hi`);')).toHaveLength(1);
    expect(caught(`const DEFAULT: RuntimeKind = 'paseo';`)).toEqual([]);
    expect(caught(`/* run('paseo', []) */ const x = 1;`)).toEqual([]);
    expect(caught(`if (command === 'paseo') return;`)).toEqual([]);
    expect(caught(`kinds.includes('paseo');`)).toEqual([]);
    expect(caught(`const r = { name: 'paseo' };`)).toEqual([]);
    expect(caught('out(`paseo send to ${name} failed`);')).toEqual([]);

    const shell = (source: string) => shellPaseoCalls('x.sh', source);
    expect(shell('role=$(paseo ls -g --json)')).toHaveLength(1);
    expect(shell('paseo send "$id" hi')).toHaveLength(1);
    expect(shell('true && paseo archive "$id"')).toHaveLength(1);
    expect(shell('for tool in node paseo git; do')).toEqual([]);
    expect(shell('# paseo send runs from the job')).toEqual([]);
    expect(shell('command -v paseo >/dev/null')).toEqual([]);
  });
});
