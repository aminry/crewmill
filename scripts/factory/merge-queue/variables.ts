// Repository variables the queue engines read and write: Mergify's switch and
// any engine's freeze variable.
import type { RunResult, Runner } from '../runner.ts';
import { firstLine, type FreezeResult, type FreezeState } from './engine.ts';

export type Variable =
  { set: false } | { set: true; value: string; updated: number };

/** A repository variable, or why it could not be read. */
export function readVariable(
  run: Runner,
  repo: string,
  name: string,
): Variable | string {
  const result: RunResult = run('gh', [
    'api',
    `repos/${repo}/actions/variables/${encodeURIComponent(name)}`,
  ]);
  if (result.code !== 0)
    return /\bHTTP 404\b/.test(result.stderr)
      ? { set: false }
      : `could not read the variable ${name}`;
  try {
    const read = JSON.parse(result.stdout) as {
      name?: unknown;
      value?: unknown;
      updated_at?: unknown;
    };
    if (read?.name !== name || typeof read.value !== 'string')
      return `could not read the variable ${name}`;
    return {
      set: true,
      value: read.value.trim(),
      updated: Date.parse(String(read.updated_at)),
    };
  } catch {
    return `could not read the variable ${name}`;
  }
}

/** Whether the freeze variable is set, unset, or unreadable. */
export function readFreezeState(
  run: Runner,
  repo: string,
  name: string,
): FreezeState {
  const freeze = readVariable(run, repo, name);
  if (typeof freeze === 'string') return { kind: 'unreadable', reason: freeze };
  return freeze.set && freeze.value !== '' ? { kind: 'on' } : { kind: 'off' };
}

/** Sets the freeze variable to `on`, or deletes it. */
export function writeFreezeVariable(
  run: Runner,
  repo: string,
  variable: string,
  on: boolean,
): FreezeResult {
  const name = encodeURIComponent(variable);
  if (!on) {
    const deleted = run('gh', [
      'api',
      '--method',
      'DELETE',
      `repos/${repo}/actions/variables/${name}`,
    ]);
    if (deleted.code !== 0 && !/\bHTTP 404\b/.test(deleted.stderr))
      return {
        ok: false,
        error: firstLine(deleted.stderr) || `exit ${deleted.code}`,
      };
    return { ok: true };
  }
  const patched = run('gh', [
    'api',
    '--method',
    'PATCH',
    `repos/${repo}/actions/variables/${name}`,
    '-f',
    `name=${variable}`,
    '-f',
    'value=on',
  ]);
  if (patched.code === 0) return { ok: true };
  if (!/\bHTTP 404\b/.test(patched.stderr))
    return {
      ok: false,
      error: firstLine(patched.stderr) || `exit ${patched.code}`,
    };
  const created = run('gh', [
    'api',
    '--method',
    'POST',
    `repos/${repo}/actions/variables`,
    '-f',
    `name=${variable}`,
    '-f',
    'value=on',
  ]);
  if (created.code !== 0)
    return {
      ok: false,
      error: firstLine(created.stderr) || `exit ${created.code}`,
    };
  return { ok: true };
}
