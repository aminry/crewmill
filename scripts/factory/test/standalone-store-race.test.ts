// The standalone runtime's store while the supervisor moves messages: a claim
// takes them from the inbox into a turn's folder, and a turn that never started
// hands them back, each by rename, while another process lists and reads the
// same folder. These tests make that move happen at the one moment that
// matters, such as between a folder's listing and the read of a file it named,
// by running the real claim or unclaim from inside the store's own file read.
import { mkdirSync, realpathSync } from 'node:fs';
import * as fs from 'node:fs';
import { basename, join, sep } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { realRunner } from '../runner.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';

/** Runs once, before the next read of a file `match` takes. */
const hook = vi.hoisted(() => ({
  beforeRead: undefined as
    | { match: (path: string) => boolean; run: (path: string) => void }
    | undefined,
}));

/** A message file in the folder. */
const inside = (dir: string) => (path: string) =>
  path.startsWith(dir + sep) && path.endsWith('.json');

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    const [path] = args;
    const once = hook.beforeRead;
    if (once && typeof path === 'string' && once.match(path)) {
      hook.beforeRead = undefined;
      once.run(path);
    }
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

afterEach(() => {
  hook.beforeRead = undefined;
});

const entry = {
  provider: 'claude',
  model: 'claude-opus-5-5',
  thinking: 'high',
  mode: 'auto',
};

function setup() {
  const root = realpathSync(testTempDir('standalone-store-race-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  for (const folder of [home, work]) mkdirSync(folder);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
  };
  const store = createSessionStore({ home, env });
  const runtime = createStandaloneRuntime({ home, run: realRunner, env });
  const start = (...more: string[]) => {
    const id = runtime.start({
      role: 'builder',
      entry,
      workspace: work,
      prompt: 'first',
    }).id!;
    for (const text of more) store.enqueue(id, text, 'queue');
    return id;
  };
  const inbox = (id: string) => inside(join(store.folder(id), 'inbox'));
  const turn = (id: string, n: number) =>
    inside(join(store.turnPath(id, n), 'messages'));
  const record = (id: string) => (path: string) =>
    path === join(store.root, `${id}.json`);
  return { store, runtime, start, inbox, turn, record };
}

describe('the standalone store while the supervisor moves messages', () => {
  test('the inbox leaves out a message a claim took after the listing, and keeps the rest', () => {
    const t = setup();
    const id = t.start('second');
    // A claim's rename of the first message, made after the listing named it.
    const claimed = join(t.store.turnPath(id, 1), 'messages');
    hook.beforeRead = {
      match: t.inbox(id),
      run: (path) => {
        mkdirSync(claimed, { recursive: true });
        fs.renameSync(path, join(claimed, basename(path)));
      },
    };
    expect(t.store.inbox(id).map(({ message }) => message.text)).toEqual([
      'second',
    ]);
    expect(hook.beforeRead).toBeUndefined();
    expect(t.store.turnMessages(id, 1).map(({ text }) => text)).toEqual([
      'first',
    ]);
  });

  test('the inbox is empty when a whole claim ran between the listing and the read', () => {
    const t = setup();
    const id = t.start('second');
    hook.beforeRead = { match: t.inbox(id), run: () => t.store.claim(id, 1) };
    expect(t.store.inbox(id)).toEqual([]);
    expect(hook.beforeRead).toBeUndefined();
    expect(t.store.turnMessages(id, 1)).toHaveLength(2);
  });

  test("a turn's messages leave out one handed back to the inbox after the listing", () => {
    const t = setup();
    const id = t.start('second');
    t.store.claim(id, 1);
    hook.beforeRead = {
      match: t.turn(id, 1),
      run: () => t.store.unclaim(id, 1),
    };
    expect(t.store.turnMessages(id, 1)).toEqual([]);
    expect(hook.beforeRead).toBeUndefined();
    expect(t.store.inbox(id)).toHaveLength(2);
  });

  test('wait sees a turn still to run when a claim takes its messages while it reads', () => {
    const t = setup();
    const id = t.start('second');
    // The supervisor starting the turn as wait polls: the claim lands as wait
    // reads the record, so the record names no turn and the inbox is empty,
    // and only the messages in turn 1's folder show the turn still to run.
    hook.beforeRead = {
      match: t.record(id),
      run: () => t.store.claim(id, 1),
    };
    expect(() => t.runtime.wait(id, 1)).toThrow(/still has a turn/);
    expect(hook.beforeRead).toBeUndefined();
  });

  test('wait sees a turn still to run when a turn that never started hands its messages back while it reads', () => {
    const t = setup();
    const id = t.start('second');
    // Claimed for turn 1, which no record names yet; then handed back while
    // wait reads the turn's folder, as the supervisor does for a turn whose
    // CLI never started or that no record names after a restart.
    t.store.claim(id, 1);
    hook.beforeRead = {
      match: t.turn(id, 1),
      run: () => t.store.unclaim(id, 1),
    };
    expect(() => t.runtime.wait(id, 1)).toThrow(/still has a turn/);
    expect(hook.beforeRead).toBeUndefined();
  });
});
