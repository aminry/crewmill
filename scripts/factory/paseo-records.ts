// Paseo's listing omits persistence and the recorded provider error. Read the
// daemon's own JSON, including archived sessions, without opening a writer.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configuredRuntimeKind } from './runtime/settings.ts';

type Agent = Record<string, unknown>;

export class PaseoStoreError extends Error {
  constructor() {
    super('Cannot read Paseo session store (paseo.db or agents)');
  }
}

export function paseoAgents(env: NodeJS.ProcessEnv, home = homedir()) {
  return join(env.PASEO_HOME || join(home, '.paseo'), 'agents');
}

function decode(json: string, id: string): Agent {
  const record = JSON.parse(json) as Agent;
  if (
    !record ||
    typeof record !== 'object' ||
    Array.isArray(record) ||
    (record.id !== undefined && record.id !== id)
  )
    throw new Error('Invalid Paseo session record');
  record.id = id;
  return record;
}

function read(dir: string, ids?: readonly string[], since?: number): Agent[] {
  const file = join(dirname(dir), 'paseo.db');
  const records: Agent[] = [];
  try {
    if (statSync(file, { throwIfNoEntry: false })) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout=5000');
        // Sweep needs the live IDs in one consistent read. Do not load
        // thousands of archived records on each scratch deletion check.
        const filter = ids
          ? ' WHERE id IN (SELECT value FROM json_each(?))'
          : since !== undefined
            ? ' WHERE updated_at >= ?'
            : '';
        const args = ids
          ? [JSON.stringify(ids)]
          : since !== undefined
            ? [new Date(since).toISOString()]
            : [];
        const query = db.prepare('SELECT id, record_json FROM agents' + filter);
        for (const row of query.iterate(...args)) {
          records.push(decode(String(row.record_json), String(row.id)));
        }
      } finally {
        db.close();
      }
    } else {
      // A new empty agents directory must not hide the moved store.
      if (statSync(dir + '.migrated', { throwIfNoEntry: false }))
        throw new Error('Migrated store lost its database');
      const folders = readdirSync(dir, { withFileTypes: true });
      let unreadable = false;
      for (const folder of folders) {
        if (!folder.isDirectory()) continue;
        const path = join(dir, folder.name);
        for (const name of readdirSync(path)) {
          if (
            !name.endsWith('.json') ||
            (ids && !ids.includes(name.slice(0, -5)))
          )
            continue;
          const legacy = join(path, name);
          if (since !== undefined && statSync(legacy).mtimeMs < since) continue;
          const json = readFileSync(legacy, 'utf8');
          try {
            records.push(decode(json, name.slice(0, -5)));
          } catch {
            // Legacy folders can contain unrelated JSON and partial writes.
            unreadable = true;
            if (ids) throw new Error('Unreadable agent');
          }
        }
      }
      if (unreadable && !records.length && !ids)
        throw new Error('No readable records');
    }
    return records;
  } catch {
    throw new PaseoStoreError();
  }
}

export function hasPaseoStore(dir: string): boolean {
  return [dir, dir + '.migrated', join(dirname(dir), 'paseo.db')].some(
    (path) => statSync(path, { throwIfNoEntry: false }) !== undefined,
  );
}

/** Only a configured standalone installation can lack Paseo history by design. */
export function installationAgents(dir: string, root?: string) {
  return root &&
    configuredRuntimeKind({ root }) === 'standalone' &&
    !hasPaseoStore(dir)
    ? undefined
    : dir;
}

export function agentRecords(
  dir: string,
  since?: number,
  ids?: readonly string[],
): Agent[] {
  return read(dir, ids, since);
}

export function agentRecord(id: string, dir: string): Agent | null {
  return read(dir, [id])[0] ?? null;
}
