import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { MAX_TAIL_BYTES, transcriptContext, TAIL_BYTES } from '../context.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const AGENT = '0743f4d6-7d0c-46de-a338-0e042362178d';
const SESSION = '1f3dcc2a-d9c0-45af-adb4-289d68a50553';
const CWD = '/fixture/alex/.paseo/worktrees/sample-team/shop-platform';
const MANGLED = '-fixture-alex--paseo-worktrees-sample-team-shop-platform';

const assistant = (
  input: number,
  read: number,
  create: number,
  extra: object = {},
) =>
  JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      usage: {
        input_tokens: input,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: create,
        output_tokens: 99,
      },
    },
    ...extra,
  });
const user = JSON.stringify({ type: 'user', message: { role: 'user' } });
const codexUsage = (input: number, cached: number) =>
  JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: 123,
        },
        total_token_usage: { input_tokens: 2_000_000 },
        model_context_window: 475_000,
      },
    },
  });

function setup(
  options: {
    lines?: string[];
    session?: unknown;
    provider?: string;
    mangled?: string | null;
    agentDir?: string;
  } = {},
) {
  const root = testTempDir('shop-context-');
  const agentsDir = join(root, 'agents');
  const projectsDir = join(root, 'projects');
  const codexSessionsDir = join(root, 'sessions');
  const dir = join(agentsDir, options.agentDir ?? 'fixture-alex-.paseo-wt-x');
  mkdirSync(dir, { recursive: true });
  mkdirSync(projectsDir);
  writeFileSync(
    join(dir, `${AGENT}.json`),
    JSON.stringify({
      id: AGENT,
      provider: options.provider ?? 'claude',
      cwd: CWD,
      persistence: {
        provider: options.provider ?? 'claude',
        sessionId: options.session === undefined ? SESSION : options.session,
      },
    }),
  );
  if (options.mangled !== null) {
    const project = join(projectsDir, options.mangled ?? MANGLED);
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, `${SESSION}.jsonl`),
      (options.lines ?? [user, assistant(5, 200_000, 60_000), user]).join(
        '\n',
      ) + '\n',
    );
  }
  return { agentsDir, projectsDir, codexSessionsDir, root };
}

function codexTranscript(lines: string[], session = SESSION) {
  const dirs = setup({ provider: 'codex', mangled: null, session });
  const day = join(dirs.codexSessionsDir, '2026', '12', '02');
  mkdirSync(day, { recursive: true });
  const file = join(day, `rollout-2026-12-02T23-21-49-${session}.jsonl`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return { dirs, file };
}

test('Paseo 0.23 resolves the same provider transcript by id after migration', () => {
  const dirs = setup({});
  const db = new DatabaseSync(join(dirname(dirs.agentsDir), 'paseo.db'));
  db.exec('CREATE TABLE agents(id TEXT PRIMARY KEY,record_json TEXT)');
  db.prepare('INSERT INTO agents VALUES(?,?)').run(
    AGENT,
    JSON.stringify({
      id: AGENT,
      provider: 'claude',
      cwd: CWD,
      persistence: { sessionId: SESSION },
    }),
  );
  db.close();
  expect(transcriptContext(AGENT, dirs)).toBe(260005);
});

describe('transcriptContext', () => {
  test('sums the input and both cache counts of the last assistant line', () => {
    const deps = setup({
      lines: [assistant(1, 10, 10), user, assistant(5, 200_000, 60_000), user],
    });
    expect(transcriptContext(AGENT, deps)).toBe(260_005);
  });

  test('finds the transcript by its session id when the folder name differs', () => {
    const deps = setup({ mangled: '-some-other-folder' });
    expect(transcriptContext(AGENT, deps)).toBe(260_005);
  });

  test('is null when there is no transcript, no agent file, or no assistant line', () => {
    expect(transcriptContext(AGENT, setup({ mangled: null }))).toBeNull();
    expect(transcriptContext(AGENT, setup({ lines: [user] }))).toBeNull();
    const deps = setup();
    expect(
      transcriptContext('11111111-1111-4111-8111-111111111111', deps),
    ).toBeNull();
  });

  test('skips sidechain lines, synthetic messages and lines with odd counts', () => {
    const synthetic = JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        model: '<synthetic>',
        usage: { input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });
    const deps = setup({
      lines: [
        assistant(5, 200_000, 60_000),
        assistant(1, 900_000, 0, { isSidechain: true }),
        synthetic,
        assistant(-1, 5, 5),
        assistant(1.5, 5, 5),
        'not json {',
      ],
    });
    expect(transcriptContext(AGENT, deps)).toBe(260_005);
  });

  test('reads only the tail: a last line past the tail is a line it can see', () => {
    const filler = JSON.stringify({ type: 'user', text: 'x'.repeat(4000) });
    const many = Array.from(
      { length: Math.ceil((TAIL_BYTES * 2) / 4000) },
      () => filler,
    );
    const deps = setup({
      lines: [assistant(1, 1, 1), ...many, assistant(7, 8, 9)],
    });
    expect(transcriptContext(AGENT, deps)).toBe(24);
    // Only the first line is an assistant line, and it is far before the most
    // that is read (a bigger window finds one the tail alone does not, below).
    const beyond = Array.from(
      { length: Math.ceil((MAX_TAIL_BYTES * 1.2) / 4000) },
      () => filler,
    );
    const far = setup({ lines: [assistant(1, 1, 1), ...beyond] });
    expect(transcriptContext(AGENT, far)).toBeNull();
  });

  test('a last line longer than the tail is still read: more of the end is read, not given up on', () => {
    const pad = 'x'.repeat(TAIL_BYTES + 4096);
    // The newest assistant line is itself larger than the tail.
    const big = setup({
      lines: [assistant(1, 1, 1), assistant(7, 8, 9, { pad })],
    });
    expect(transcriptContext(AGENT, big)).toBe(24);
    // A giant line after the last assistant line: that assistant line is the newest.
    const after = setup({
      lines: [assistant(7, 8, 9), JSON.stringify({ type: 'user', pad })],
    });
    expect(transcriptContext(AGENT, after)).toBe(24);
  });

  test('the window grows until a context is found, not only until a line is whole', () => {
    const pad = 'x'.repeat(TAIL_BYTES + 4096);
    // Short non-assistant lines (hooks, snapshots) after a large tool result.
    const deps = setup({
      lines: [
        assistant(7, 8, 9),
        JSON.stringify({ type: 'user', pad }),
        JSON.stringify({ type: 'system', subtype: 'hook' }),
      ],
    });
    expect(transcriptContext(AGENT, deps)).toBe(24);
    // A context further back than the tail, past ordinary lines, is the newest one.
    const filler = JSON.stringify({ type: 'user', text: 'x'.repeat(4000) });
    const back = setup({
      lines: [
        assistant(1, 2, 3),
        ...Array.from(
          { length: Math.ceil((TAIL_BYTES * 2) / 4000) },
          () => filler,
        ),
      ],
    });
    expect(transcriptContext(AGENT, back)).toBe(6);
  });

  test('a last line past the most that is read gives null, not an older line', () => {
    const pad = 'x'.repeat(MAX_TAIL_BYTES + 4096);
    const deps = setup({
      lines: [assistant(1, 1, 1), assistant(7, 8, 9, { pad })],
    });
    expect(transcriptContext(AGENT, deps)).toBeNull();
  });

  test('refuses an id or a session id that is not a UUID, before any path use', () => {
    const deps = setup();
    for (const bad of [
      '../../etc/passwd',
      `${AGENT}/../${AGENT}`,
      `${AGENT}.json`,
      '',
      'Z743f4d6-7d0c-46de-a338-0e042362178d',
    ])
      expect(transcriptContext(bad, deps)).toBeNull();
    for (const session of [
      '../../../../etc/hosts',
      `${SESSION}/../x`,
      42,
      null,
    ])
      expect(transcriptContext(AGENT, setup({ session }))).toBeNull();
  });

  test('does not follow a symlinked transcript out of the projects folder', () => {
    const deps = setup({ mangled: null });
    const outside = join(deps.root, 'outside.jsonl');
    writeFileSync(outside, assistant(1, 2, 3) + '\n');
    const project = join(deps.projectsDir, MANGLED);
    mkdirSync(project);
    symlinkSync(outside, join(project, `${SESSION}.jsonl`));
    expect(transcriptContext(AGENT, deps)).toBeNull();
  });

  test('reads the newest Codex request input, with cached input already included', () => {
    const { dirs } = codexTranscript([
      codexUsage(305_000, 300_000),
      codexUsage(452_500, 450_000),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'token_count', info: null },
      }),
      user,
    ]);
    expect(transcriptContext(AGENT, dirs)).toBe(452_500);
  });

  test('reads only the Codex rollout for the agent when two sessions share a date', () => {
    const { dirs, file } = codexTranscript([codexUsage(452_500, 450_000)]);
    const other = '00000000-1111-4222-8333-444444444444';
    writeFileSync(
      join(dirname(file), `rollout-2026-12-02T22-00-00-${other}.jsonl`),
      `${codexUsage(85_000, 80_000)}\n`,
    );
    expect(transcriptContext(AGENT, dirs)).toBe(452_500);
  });

  test('rejects a non-UUID Codex session ID even when a matching rollout exists', () => {
    const { dirs } = codexTranscript([codexUsage(452_500, 450_000)], 'invalid');
    expect(transcriptContext(AGENT, dirs)).toBeNull();
  });

  test('waits for a new Codex measurement after compaction', () => {
    const compacted = JSON.stringify({ type: 'compacted', payload: {} });
    const { dirs } = codexTranscript([codexUsage(452_500, 450_000), compacted]);
    expect(transcriptContext(AGENT, dirs)).toBeNull();
    const resumed = codexTranscript([
      codexUsage(452_500, 450_000),
      compacted,
      codexUsage(22_000, 20_000),
    ]);
    expect(transcriptContext(AGENT, resumed.dirs)).toBe(22_000);
  });

  test('does not read a Codex transcript through a symlink outside the sessions directory', () => {
    const { dirs, file } = codexTranscript([]);
    const outside = join(dirs.root, 'outside.jsonl');
    writeFileSync(outside, `${codexUsage(452_500, 450_000)}\n`);
    unlinkSync(file);
    symlinkSync(outside, file);
    expect(transcriptContext(AGENT, dirs)).toBeNull();
  });

  test('is null for unsupported providers and Codex sessions with no rollout', () => {
    expect(transcriptContext(AGENT, setup({ provider: 'unknown' }))).toBeNull();
    expect(transcriptContext(AGENT, setup({ provider: 'codex' }))).toBeNull();
  });
});
