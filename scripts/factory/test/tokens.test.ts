import {
  mkdirSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import {
  listPrice,
  PRICES,
  readAntigravityUsage,
  readCodexUsage,
  readSessionTokens,
  readUsage,
  sessionCostReader,
  standaloneUsage,
  standardListPrice,
  taskUsageReader,
  type Usage,
} from '../tokens.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { MODEL_ENTRIES } from '../model-routes.ts';
import { utcDayOf } from '../prices.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { PROJECT } from '../project.ts';

/** The UTC day a test's turn ran on, for its list price. */
const DAY = '2026-12-25';

/** A million each of uncached input, cache reads and output. */
const MILLION = { input: 1_000_000, read: 1_000_000, output: 1_000_000 };
const MILLION_TOKENS = { ...MILLION, write5m: 0, write1h: 0 };
// Gemini 3.6 and 3.8 Flash per million: $0.75 in, $0.075 cached, $3.75 out
// through 2026-12-31, and twice that from 2027-01-01.
const FLASH_2026 = 0.75 + 0.075 + 3.75;
const FLASH_2027 = 1.5 + 0.15 + 7.5;

const SESSION = '1f3dcc2a-d9c0-45af-adb4-289d68a50553';
const CWD = '/fixture/alex/.paseo/worktrees/sample-team/shop-platform';
const MANGLED = '-fixture-alex--paseo-worktrees-sample-team-shop-platform';

interface Request {
  id?: string;
  ts?: string;
  model?: string;
  input?: number;
  write5m?: number;
  write1h?: number;
  read?: number;
  output?: number;
  extra?: Record<string, unknown>;
  usageExtra?: Record<string, unknown>;
}

/** One assistant line as Claude Code writes it: one per content block, the same usage on each. */
const line = (request: Request) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: request.ts ?? '2026-12-08T10:00:00.000Z',
    message: {
      id: request.id,
      role: 'assistant',
      model: request.model ?? 'claude-opus-5-5',
      usage: {
        input_tokens: request.input ?? 0,
        cache_creation_input_tokens:
          (request.write5m ?? 0) + (request.write1h ?? 0),
        cache_read_input_tokens: request.read ?? 0,
        output_tokens: request.output ?? 0,
        cache_creation: {
          ephemeral_5m_input_tokens: request.write5m ?? 0,
          ephemeral_1h_input_tokens: request.write1h ?? 0,
        },
        service_tier: 'standard',
        speed: 'standard',
        inference_geo: 'global',
        ...request.usageExtra,
      },
    },
    ...request.extra,
  });

const user = JSON.stringify({
  type: 'user',
  timestamp: '2026-12-08T10:00:00.000Z',
  message: { role: 'user', content: 'the word "usage" in a prompt' },
});

function transcript(lines: string[]) {
  const dir = testTempDir('shop-tokens-');
  const file = join(dir, 'session.jsonl');
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

const only = (usage: Partial<Usage>): Usage => ({
  input: 0,
  cacheWrite: 0,
  cacheRead: 0,
  output: 0,
  dollars: 0,
  unpriced: 0,
  ...usage,
});

describe('readUsage', () => {
  test('counts each request once by message id, in its four billing classes', () => {
    const request = {
      id: 'msg_1',
      input: 3,
      write5m: 100,
      write1h: 1000,
      read: 50_000,
      output: 400,
    };
    const file = transcript([user, line(request), line(request), user]);
    const usage = readUsage([file], ['2026-12-08']);
    expect(usage['2026-12-08']).toMatchObject({
      input: 3,
      cacheWrite: 1100,
      cacheRead: 50_000,
      output: 400,
      unpriced: 0,
    });
  });

  test('puts each request on the UTC day of its timestamp, and returns only the days asked for', () => {
    const file = transcript([
      line({ id: 'a', ts: '2026-12-07T23:59:59.000Z', output: 1 }),
      line({ id: 'b', ts: '2026-12-08T00:00:00.000Z', output: 2 }),
      line({ id: 'c', ts: '2026-12-08T23:00:00.000Z', output: 4 }),
      line({ id: 'd', ts: '2026-12-09T00:00:01.000Z', output: 8 }),
    ]);
    const usage = readUsage([file], ['2026-12-08', '2026-12-09']);
    expect(Object.keys(usage).sort()).toEqual(['2026-12-08', '2026-12-09']);
    expect(usage['2026-12-08']?.output).toBe(6);
    expect(usage['2026-12-09']?.output).toBe(8);
  });

  test('counts subagent (sidechain) requests, and skips synthetic, malformed and odd lines', () => {
    const file = transcript([
      line({ id: 'a', output: 1 }),
      line({ id: 'b', output: 2, extra: { isSidechain: true } }),
      line({ id: 'c', output: 1000, model: '<synthetic>' }),
      line({ id: 'd', output: -5 }),
      line({ id: 'e', output: 1.5 }),
      line({ id: 'f', output: 1000, ts: 'yesterday' }),
      'not json { "usage"',
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-08T10:00:00.000Z',
        message: { role: 'user', usage: { output_tokens: 1000 } },
      }),
    ]);
    expect(readUsage([file], ['2026-12-08'])['2026-12-08']?.output).toBe(3);
  });

  test('a message id seen in two files counts once', () => {
    const first = transcript([line({ id: 'same', output: 7 })]);
    const second = transcript([line({ id: 'same', output: 7 })]);
    expect(readUsage([first, second], ['2026-12-08'])['2026-12-08']).toEqual(
      readUsage([first], ['2026-12-08'])['2026-12-08'],
    );
  });

  test('reads lines that span read chunks, multi-byte text included', () => {
    const long = JSON.stringify({
      type: 'user',
      timestamp: '2026-12-08T10:00:00.000Z',
      message: { role: 'user', content: 'é→'.repeat(500) },
    });
    const file = transcript([
      long,
      line({ id: 'a', output: 5, extra: { note: 'ü'.repeat(70) } }),
      long,
      line({ id: 'b', output: 6 }),
    ]);
    for (const chunk of [7, 64, 1000, 1 << 20])
      expect(readUsage([file], ['2026-12-08'], chunk)['2026-12-08']).toEqual(
        only({ output: 11, dollars: (11 * 20) / 1e6 }),
      );
  });
});

describe('listPrice', () => {
  test('prices each class at the model’s list price, 1-hour cache writes at 2x and 5-minute ones at 1.25x', () => {
    // Claude Opus 5.5: $4 in, $20 out, $5 and $8 cache writes, $0.20 cache reads, per million.
    expect(
      listPrice(
        'claude-opus-5-5',
        {
          input: 1_000_000,
          write5m: 1_000_000,
          write1h: 1_000_000,
          read: 1_000_000,
          output: 1_000_000,
        },
        DAY,
      ),
    ).toBeCloseTo(4 + 5 + 8 + 0.2 + 20, 9);
    expect(
      listPrice(
        'claude-sonnet-5-5',
        {
          input: 1_000_000,
          write5m: 0,
          write1h: 1_000_000,
          read: 10_000_000,
          output: 1_000_000,
        },
        DAY,
      ),
    ).toBeCloseTo(2 + 4 + 1 + 10, 9);
  });

  test('Claude Haiku 5.5 has a second rate card for prompts over 100K tokens', () => {
    const short = {
      input: 1000,
      write5m: 0,
      write1h: 0,
      read: 99_000,
      output: 1_000_000,
    };
    expect(listPrice('claude-haiku-5-5', short, DAY)).toBeCloseTo(
      (1000 * 0.1 + 99_000 * 0.01) / 1e6 + 0.5,
      9,
    );
    expect(
      listPrice('claude-haiku-5-5', { ...short, read: 99_001 }, DAY),
    ).toBeCloseTo((1000 * 0.5 + 99_001 * 0.05) / 1e6 + 2.5, 9);
  });

  test('a model without a list price here is null', () => {
    expect(
      listPrice(
        'claude-unknown-9',
        {
          input: 1,
          write5m: 0,
          write1h: 0,
          read: 0,
          output: 0,
        },
        DAY,
      ),
    ).toBeNull();
  });
});

describe('readUsage pricing', () => {
  test('sums list-price dollars, and counts the tokens of an unpriced request without pricing it', () => {
    const file = transcript([
      line({ id: 'a', input: 1_000_000 }),
      line({ id: 'b', model: 'claude-unknown-9', input: 1_000_000 }),
      line({
        id: 'c',
        input: 1_000_000,
        usageExtra: { speed: 'fast' },
      }),
      line({
        id: 'd',
        input: 1_000_000,
        usageExtra: { inference_geo: 'us' },
      }),
    ]);
    expect(readUsage([file], ['2026-12-08'])['2026-12-08']).toEqual(
      only({ input: 4_000_000, dollars: 4, unpriced: 3 }),
    );
  });
});

/** The Paseo team label the test sessions carry. */
const TEAM = PROJECT.team;

const AGENT = (n: number) => `0743f4d6-7d0c-46de-a338-0e04236217${10 + n}`;

function home() {
  const root = testTempDir('shop-tokens-home-');
  const dirs = {
    agentsDir: join(root, 'agents'),
    projectsDir: join(root, 'projects'),
    codexSessionsDir: join(root, 'sessions'),
  };
  mkdirSync(join(dirs.agentsDir, 'folder'), { recursive: true });
  mkdirSync(join(dirs.projectsDir, MANGLED), { recursive: true });
  const agent = (
    n: number,
    fields: {
      provider?: string;
      team?: string;
      role?: string;
      session?: string;
      created?: string;
      active?: string;
    } = {},
  ) =>
    writeFileSync(
      join(dirs.agentsDir, 'folder', `${AGENT(n)}.json`),
      JSON.stringify({
        id: AGENT(n),
        provider: fields.provider ?? 'claude',
        cwd: CWD,
        labels: { team: fields.team ?? TEAM, role: fields.role },
        createdAt: fields.created ?? '2026-12-01T00:00:00.000Z',
        lastActivityAt: fields.active ?? '2026-12-08T12:00:00.000Z',
        persistence: { sessionId: fields.session ?? SESSION },
      }),
    );
  const write = (file: string, lines: string[]) => {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, `${lines.join('\n')}\n`);
  };
  return { dirs, agent, write };
}

describe('readSessionTokens', () => {
  test.each([
    ['claude-opus-5-6', 4, 5, 8, 0.2, 20],
    ['claude-sonnet-5-6', 2, 2.5, 4, 0.1, 10],
  ] as const)(
    'prices a %s session including both cache lifetimes',
    (model, input, short, long, read, output) => {
      const h = home();
      h.agent(1, { role: 'platform' });
      h.write(join(h.dirs.projectsDir, MANGLED, `${SESSION}.jsonl`), [
        line({
          id: 'a',
          model,
          input: 1000,
          write5m: 2000,
          write1h: 3000,
          read: 4000,
          output: 5000,
        }),
      ]);
      const sessions = readSessionTokens(h.dirs, ['2026-12-08'], TEAM);
      const day = sessions[AGENT(1)]?.days?.['2026-12-08'];
      expect(day?.unpriced).toBe(0);
      expect(day?.dollars).toBeCloseTo(
        (input + 2 * short + 3 * long + 4 * read + 5 * output) / 1000,
        12,
      );
    },
  );

  test('reads a shop Claude session’s transcript, its subagents’ and workflow agents’, and its compaction calls, by day', () => {
    const h = home();
    h.agent(1, { role: 'platform' });
    const session = join(h.dirs.projectsDir, MANGLED, SESSION);
    h.write(`${session}.jsonl`, [line({ id: 'a', output: 1 })]);
    h.write(join(session, 'subagents', 'agent-x.jsonl'), [
      line({ id: 'b', output: 2, extra: { isSidechain: true } }),
    ]);
    h.write(join(session, 'subagents', 'workflows', 'wf_1', 'agent-y.jsonl'), [
      line({ id: 'c', output: 4, extra: { isSidechain: true } }),
    ]);
    h.write(join(session, 'subagents', 'model-calls', 'calls.jsonl.record'), [
      JSON.stringify({
        type: 'attachment',
        timestamp: '2026-12-08T10:00:00.000Z',
        attachment: {
          type: 'model_call',
          source: 'compact',
          sent: { model: 'claude-sonnet-5-5', messages: ['"usage"'] },
        },
      }),
      JSON.stringify({
        type: 'attachment',
        timestamp: '2026-12-08T10:01:00.000Z',
        attachment: {
          type: 'model_call',
          source: 'compact',
          came: {
            requestId: 'req_1',
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 1000,
              output_tokens: 8,
            },
          },
        },
      }),
    ]);
    h.write(join(session, 'tool-results', 'big.jsonl'), [
      line({ id: 'z', output: 1000 }),
    ]);
    const sessions = readSessionTokens(h.dirs, ['2026-12-08'], TEAM);
    expect(Object.keys(sessions[AGENT(1)]?.days ?? {})).toEqual(['2026-12-08']);
    expect(sessions[AGENT(1)]).toMatchObject({
      role: 'platform',
      days: {
        '2026-12-08': {
          input: 10,
          cacheRead: 1000,
          output: 15,
          unpriced: 0,
        },
      },
    });
    // Opus output at $20 a million; the compaction at Sonnet's $2, $0.10 and $10.
    expect(sessions[AGENT(1)]?.days?.['2026-12-08']?.dollars).toBeCloseTo(
      (7 * 20 + 10 * 2 + 1000 * 0.1 + 8 * 10) / 1e6,
      12,
    );
  });

  test('a session on another harness, or with no transcript, is not readable, with its active days, never zero', () => {
    const h = home();
    h.agent(1, { provider: 'antigravity', role: 'alpha-ai' });
    h.agent(2, { provider: 'devin', role: 'devin' });
    h.agent(3, {
      role: 'backend-a',
      session: '2f3dcc2a-d9c0-45af-adb4-289d68a50553',
    });
    h.agent(4, {
      provider: 'devin',
      role: 'devin',
      created: '2026-12-08T20:00:00.000Z',
      active: '2026-12-09T03:00:00.000Z',
    });
    const sessions = readSessionTokens(
      h.dirs,
      ['2026-12-08', '2026-12-09'],
      TEAM,
    );
    // No conversation database for the Antigravity session: its record is missing.
    expect(sessions[AGENT(1)]).toEqual({
      role: 'alpha-ai',
      provider: 'antigravity',
      unreadable: { reason: 'conversation missing', days: ['2026-12-08'] },
    });
    expect(sessions[AGENT(2)]?.unreadable?.reason).toBe('devin');
    expect(sessions[AGENT(3)]?.unreadable?.reason).toBe('transcript missing');
    expect(sessions[AGENT(4)]?.unreadable?.days).toEqual([
      '2026-12-08',
      '2026-12-09',
    ]);
  });

  test('skips other teams, and sessions not active on any day read', () => {
    const h = home();
    h.agent(1, { team: 'other', role: 'platform' });
    h.agent(2, { role: 'platform', active: '2026-12-07T23:59:00.000Z' });
    h.agent(3, { role: 'platform', created: '2026-12-09T00:00:00.000Z' });
    h.write(join(h.dirs.projectsDir, MANGLED, `${SESSION}.jsonl`), [
      line({ id: 'a', output: 1 }),
    ]);
    expect(readSessionTokens(h.dirs, ['2026-12-08'], TEAM)).toEqual({});
  });

  test('a transcript last written before the first day read is not opened, and a session with no request is left out', () => {
    const h = home();
    h.agent(1, { role: 'platform' });
    const file = join(h.dirs.projectsDir, MANGLED, `${SESSION}.jsonl`);
    h.write(file, [line({ id: 'a', output: 1 })]);
    const old = new Date('2026-12-07T12:00:00Z');
    utimesSync(file, old, old);
    expect(readSessionTokens(h.dirs, ['2026-12-08'], TEAM)).toEqual({});
  });

  test('[issue 3357] a symlink under subagents/ pointing outside the transcript root is neither read nor counted', () => {
    const h = home();
    h.agent(1, { role: 'platform' });
    const session = join(h.dirs.projectsDir, MANGLED, SESSION);
    h.write(`${session}.jsonl`, [line({ id: 'main', output: 1 })]);
    const outside = testTempDir('shop-tokens-outside-');
    const escapedFile = join(outside, 'escaped.jsonl');
    writeFileSync(
      escapedFile,
      `${line({ id: 'escaped-file', output: 1000, extra: { isSidechain: true } })}\n`,
    );
    const escapedDir = join(outside, 'dir');
    mkdirSync(escapedDir, { recursive: true });
    writeFileSync(
      join(escapedDir, 'nested.jsonl'),
      `${line({ id: 'escaped-dir', output: 2000, extra: { isSidechain: true } })}\n`,
    );
    const subagents = join(session, 'subagents');
    mkdirSync(subagents, { recursive: true });
    symlinkSync(escapedFile, join(subagents, 'agent-escaped.jsonl'));
    symlinkSync(escapedDir, join(subagents, 'linked-dir'));
    const sessions = readSessionTokens(h.dirs, ['2026-12-08'], TEAM);
    expect(sessions[AGENT(1)]?.days?.['2026-12-08']?.output).toBe(1);
  });

  test('[issue 3360] readSessionTokens returns the same result whatever order days arrive in', () => {
    const h = home();
    h.agent(1, {
      role: 'platform',
      created: '2026-12-07T00:00:00.000Z',
      active: '2026-12-09T12:00:00.000Z',
    });
    h.agent(2, {
      provider: 'devin',
      role: 'devin',
      created: '2026-12-07T00:00:00.000Z',
      active: '2026-12-09T12:00:00.000Z',
    });
    const file = join(h.dirs.projectsDir, MANGLED, `${SESSION}.jsonl`);
    h.write(file, [
      line({ id: 'd7', ts: '2026-12-07T10:00:00.000Z', output: 3 }),
      line({ id: 'd8', ts: '2026-12-08T10:00:00.000Z', output: 5 }),
    ]);
    // Set mtime to the middle day: newest-first days[0] = 2026-12-09 would
    // skip this transcript if days were not sorted before computing `from`.
    const mid = new Date('2026-12-08T18:00:00Z');
    utimesSync(file, mid, mid);

    const oldestFirst = readSessionTokens(
      h.dirs,
      ['2026-12-07', '2026-12-08', '2026-12-09'],
      TEAM,
    );
    const newestFirst = readSessionTokens(
      h.dirs,
      ['2026-12-09', '2026-12-08', '2026-12-07'],
      TEAM,
    );
    const mixed = readSessionTokens(
      h.dirs,
      ['2026-12-08', '2026-12-09', '2026-12-07', '2026-12-08'],
      TEAM,
    );
    expect(oldestFirst[AGENT(1)]?.days?.['2026-12-07']?.output).toBe(3);
    expect(oldestFirst[AGENT(1)]?.days?.['2026-12-08']?.output).toBe(5);
    expect(oldestFirst[AGENT(2)]?.unreadable?.days).toEqual([
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
    ]);
    expect(newestFirst).toEqual(oldestFirst);
    expect(mixed).toEqual(oldestFirst);
  });
});

describe('[Shop#3501] list prices of the other harnesses', () => {
  test('an OpenAI prompt over 272k tokens is on the long-context card', () => {
    const small = {
      input: 1_000_000,
      write5m: 0,
      write1h: 0,
      read: 0,
      output: 0,
    };
    expect(
      listPrice('gpt-6.2-sol', { ...small, input: 100_000 }, DAY),
    ).toBeCloseTo(0.2, 9);
    // Over 272k: $4 a million, not $2.
    expect(listPrice('gpt-6.2-sol', small, DAY)).toBeCloseTo(4, 9);
    expect(
      listPrice(
        'gpt-6.2-sol',
        { ...small, input: 200_000, read: 100_000 },
        DAY,
      ),
    ).toBeCloseTo((200_000 * 4 + 100_000 * 0.2) / 1e6, 9);
  });

  test('a Claude model Antigravity names with its effort is priced as the model', () => {
    const tokens = {
      input: 1_000_000,
      write5m: 0,
      write1h: 0,
      read: 0,
      output: 0,
    };
    expect(listPrice('claude-opus-5-5-high', tokens, DAY)).toBe(4);
    expect(listPrice('gemini-4-neon', tokens, DAY)).toBe(3);
    expect(listPrice('codex-auto-review', tokens, DAY)).toBeNull();
  });

  test('gpt-6.2-astra uses its short-context and >272k long-context cards', () => {
    const short = {
      input: 100_000,
      write5m: 50_000,
      write1h: 25_000,
      read: 50_000,
      output: 10_000,
    };
    // 100k*$8 + 50k*$10 + 25k*$20 + 50k*$0.40 + 10k*$40 per million = $2.22.
    expect(listPrice('gpt-6.2-astra', short, DAY)).toBeCloseTo(2.22, 9);
    expect(standardListPrice('gpt-6.2-astra', short, DAY)).toBeCloseTo(2.22, 9);

    const long = {
      input: 200_000,
      write5m: 50_000,
      write1h: 25_000,
      read: 50_000,
      output: 10_000,
    };
    // Prompt is 325k (>272k): 200k*$16 + 50k*$20 + 25k*$40 + 50k*$0.80 + 10k*$60 per million = $5.84.
    expect(listPrice('gpt-6.2-astra', long, DAY)).toBeCloseTo(5.84, 9);
    // Cumulative standard pricing stays on the short-context card:
    // 200k*$8 + 50k*$10 + 25k*$20 + 50k*$0.40 + 10k*$40 per million = $3.02.
    expect(standardListPrice('gpt-6.2-astra', long, DAY)).toBeCloseTo(3.02, 9);
  });

  test('every model routed in MODEL_ENTRIES resolves to a positive price card', () => {
    const sample = {
      input: 1000,
      write5m: 0,
      write1h: 0,
      read: 0,
      output: 1000,
    };
    for (const [route, entry] of Object.entries(MODEL_ENTRIES)) {
      const model = entry.model ?? '';
      expect(model, route).not.toBe('');
      expect(Object.hasOwn(PRICES, model), `${route} (${model})`).toBe(true);
      for (const day of [DAY, '2027-01-01']) {
        const one = listPrice(model, sample, day);
        const standard = standardListPrice(model, sample, day);
        expect(one, `${route} (${model}) on ${day}`).toBeGreaterThan(0);
        expect(standard, `${route} (${model}) on ${day}`).toBeGreaterThan(0);
      }
    }
  });
});

/** A protocol buffer, as Antigravity writes its records. */
const varint = (value: number) => {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
};
const pb = (...fields: [number, number | string | Buffer][]) =>
  Buffer.concat(
    fields.map(([no, value]) => {
      if (typeof value === 'number')
        return Buffer.concat([varint(no * 8), varint(value)]);
      const bytes = typeof value === 'string' ? Buffer.from(value) : value;
      return Buffer.concat([varint(no * 8 + 2), varint(bytes.length), bytes]);
    }),
  );
const entry = (key: string, value: string) =>
  [20, pb([1, key], [2, value])] as [number, Buffer];

const CASCADE = '03dc778d-1e9a-4142-bc6b-c4dcb6236ba9';
const SUBAGENT = '0fe47731-0000-4000-8000-000000000001';
const OTHER = '0fe47731-0000-4000-8000-000000000002';

describe('[Shop#3501] Antigravity sessions', () => {
  function antigravityHome() {
    const h = home();
    const conversations = join(dirname(h.dirs.agentsDir), 'conversations');
    mkdirSync(conversations, { recursive: true });
    const dirs = { ...h.dirs, antigravityDirs: [conversations] };
    const record = (n: number, cascade: string, role: string) =>
      writeFileSync(
        join(h.dirs.agentsDir, 'folder', `${AGENT(n)}.json`),
        JSON.stringify({
          id: AGENT(n),
          provider: 'antigravity',
          labels: { team: TEAM, role },
          createdAt: '2026-12-01T00:00:00.000Z',
          lastActivityAt: '2026-12-09T12:00:00.000Z',
          persistence: {
            sessionId: 'opaque-plugin-handle',
            metadata: {
              pluginProviderPersistence: {
                version: 1,
                data: { sessionId: cascade },
              },
            },
          },
        }),
      );
    /** A conversation database: steps at `times`, and model calls. */
    const conversation = (
      cascade: string,
      root: string,
      times: string[],
      calls: {
        request: string;
        step: number;
        id: number;
        model?: string;
        input: number;
        read: number;
        output: number;
      }[],
    ) => {
      const db = new DatabaseSync(join(conversations, `${cascade}.db`));
      db.exec(
        'CREATE TABLE steps (idx integer PRIMARY KEY, metadata blob); CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob);',
      );
      times.forEach((time, index) =>
        db
          .prepare('INSERT INTO steps VALUES (?, ?)')
          .run(index, pb([1, pb([1, Date.parse(time) / 1000], [2, 5])])),
      );
      calls.forEach((call, index) =>
        db
          .prepare('INSERT INTO gen_metadata VALUES (?, ?)')
          .run(
            index,
            pb(
              [4, 'execution'],
              [
                1,
                pb(
                  [3, call.id],
                  [
                    4,
                    pb(
                      [1, call.id],
                      [2, call.input],
                      [3, call.output],
                      [5, call.read],
                      [6, 24],
                    ),
                  ],
                  ...(call.model
                    ? ([[19, call.model]] as [number, string][])
                    : []),
                  entry('request_id', call.request),
                  entry('last_step_index', String(call.step)),
                  entry('root_cascade_id', root),
                ),
              ],
            ),
          ),
      );
      db.close();
    };
    return { dirs, record, conversation, conversations };
  }

  test('each model call once, on its step’s day, the session’s subagents included, priced at list price', () => {
    const a = antigravityHome();
    a.record(1, CASCADE, 'backend-b');
    a.conversation(
      CASCADE,
      CASCADE,
      ['2026-12-08T23:59:00Z', '2026-12-09T00:01:00Z'],
      [
        {
          request: 'r1',
          step: 0,
          id: 1532,
          model: 'gemini-4-neon',
          input: 7,
          read: 0,
          output: 1,
        },
        {
          request: 'r2',
          step: 1,
          id: 1532,
          model: 'gemini-4-neon',
          input: 1_000_000,
          read: 9_000_000,
          output: 100_000,
        },
        // A retried row of the same request counts once.
        {
          request: 'r2',
          step: 1,
          id: 1532,
          model: 'gemini-4-neon',
          input: 1_000_000,
          read: 9_000_000,
          output: 100_000,
        },
        // Unnamed: priced as the model of its ID.
        {
          request: 'r3',
          step: 1,
          id: 1402,
          input: 1_000_000,
          read: 0,
          output: 0,
        },
      ],
    );
    a.conversation(
      SUBAGENT,
      CASCADE,
      ['2026-12-09T01:00:00Z'],
      [
        {
          request: 's1',
          step: 0,
          id: 1427,
          model: 'gemini-4-carbon',
          input: 0,
          read: 0,
          output: 1_000_000,
        },
      ],
    );
    a.conversation(
      OTHER,
      OTHER,
      ['2026-12-09T01:00:00Z'],
      [
        {
          request: 'o1',
          step: 0,
          id: 1532,
          model: 'gemini-4-neon',
          input: 5,
          read: 5,
          output: 5,
        },
      ],
    );
    const before = readdirSync(a.conversations).sort();
    const sessions = readSessionTokens(a.dirs, ['2026-12-09'], TEAM);
    expect(sessions[AGENT(1)]?.provider).toBe('antigravity');
    expect(sessions[AGENT(1)]?.days?.['2026-12-09']).toMatchObject({
      input: 2_000_000,
      cacheWrite: 0,
      cacheRead: 9_000_000,
      output: 1_100_000,
      unpriced: 0,
    });
    // Neon $3 in, $0.15 cached, $15 out; Opus $4 in; Carbon $20 out.
    expect(sessions[AGENT(1)]?.days?.['2026-12-09']?.dollars).toBeCloseTo(
      3 + 1.35 + 1.5 + 4 + 20,
      6,
    );
    // Read-only: an idle conversation gets no log or index files beside it.
    expect(readdirSync(a.conversations).sort()).toEqual(before);
  });

  test('each model call is priced on its step’s day, across a price change', () => {
    const a = antigravityHome();
    a.conversation(
      CASCADE,
      CASCADE,
      // A step past year 9999 has no day: its call is on the one before it.
      [
        '2026-12-31T23:59:59Z',
        '2027-01-01T00:00:00Z',
        '+010000-01-01T00:00:00Z',
      ],
      [0, 1, 2].map((step) => ({
        request: `r${String(step)}`,
        step,
        id: 1,
        model: 'gemini-3.6-flash',
        ...MILLION,
      })),
    );
    const usage = readAntigravityUsage(
      [join(a.conversations, `${CASCADE}.db`)],
      null,
    );
    expect(Object.keys(usage).sort()).toEqual(['2026-12-31', '2027-01-01']);
    expect(usage['2026-12-31']?.dollars).toBeCloseTo(FLASH_2026, 6);
    expect(usage['2027-01-01']?.dollars).toBeCloseTo(2 * FLASH_2027, 6);
  });

  test('a session whose own conversation is gone is not readable, whatever its subagents left', () => {
    const a = antigravityHome();
    a.record(1, CASCADE, 'platform');
    a.conversation(
      SUBAGENT,
      CASCADE,
      ['2026-12-09T01:00:00Z'],
      [
        {
          request: 's1',
          step: 0,
          id: 1532,
          model: 'gemini-4-neon',
          input: 1,
          read: 0,
          output: 1,
        },
      ],
    );
    expect(readSessionTokens(a.dirs, ['2026-12-09'], TEAM)[AGENT(1)]).toEqual({
      role: 'platform',
      provider: 'antigravity',
      unreadable: { reason: 'conversation missing', days: ['2026-12-09'] },
    });
  });
});

describe('[Shop#3501] Codex sessions', () => {
  const THREAD = '01a22920-ac7e-7ca0-a188-ae1d7a65a51e';
  const REVIEW = '01a23e73-9ca4-7130-97eb-ecc624372b94';
  const codexLine = (value: Record<string, unknown>) => JSON.stringify(value);
  const meta = (id: string, session: string) =>
    codexLine({
      timestamp: '2026-12-09T00:00:00.000Z',
      type: 'session_meta',
      payload: { id, session_id: session, base_instructions: 'x'.repeat(2000) },
    });
  const turn = (model: string) =>
    codexLine({
      timestamp: '2026-12-09T00:00:01.000Z',
      type: 'turn_context',
      payload: { model, effort: 'high' },
    });
  const record = (
    response: string,
    ts: string,
    input: number,
    cached: number,
    output: number,
  ) =>
    codexLine({
      timestamp: ts,
      type: 'token_usage_record',
      payload: {
        response_id: response,
        usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          cache_write_input_tokens: 0,
          output_tokens: output,
          reasoning_output_tokens: 0,
          total_tokens: input + output,
        },
      },
    });

  function codexHome() {
    const h = home();
    const archived = join(
      dirname(h.dirs.codexSessionsDir),
      'archived_sessions',
    );
    mkdirSync(archived, { recursive: true });
    const dirs = { ...h.dirs, codexArchivedDir: archived };
    h.agent(1, {
      provider: 'codex',
      role: 'reviewer',
      session: THREAD,
      active: '2026-12-09T12:00:00.000Z',
    });
    return { ...h, dirs, archived };
  }

  test('the task reader only uses transcripts for the expected team and provider', () => {
    const c = codexHome();
    c.agent(2, {
      provider: 'codex',
      team: 'another-team',
      role: 'reviewer',
      session: THREAD,
    });
    c.write(
      join(
        c.dirs.codexSessionsDir,
        '2026',
        '12',
        '09',
        `rollout-2026-12-09T00-00-00-${THREAD}.jsonl`,
      ),
      [
        meta(THREAD, THREAD),
        turn('gpt-6.2-sol'),
        record('r1', '2026-12-09T01:00:00.000Z', 100, 40, 10),
      ],
    );
    const read = taskUsageReader(c.dirs, TEAM);
    const created = Date.parse('2026-12-09T00:00:00.000Z');
    expect(read(AGENT(1), 'codex', created)?.output).toBe(10);
    expect(read(AGENT(2), 'codex', created)).toBeNull();
    expect(read(AGENT(1), 'claude', created)).toBeNull();
  });

  test('each response once, by its timestamp’s day, the long-context card above 272k, and the session’s review threads', () => {
    const c = codexHome();
    c.write(
      join(
        c.dirs.codexSessionsDir,
        '2026',
        '12',
        '08',
        `rollout-2026-12-08T10-00-00-${THREAD}.jsonl`,
      ),
      [
        meta(THREAD, THREAD),
        turn('gpt-6.2-sol'),
        record('r0', '2026-12-08T23:00:00.000Z', 999, 0, 999),
        // 300k of prompt, 100k of it cached: the long card.
        record('r1', '2026-12-09T01:00:00.000Z', 300_000, 100_000, 1000),
        record('r1', '2026-12-09T01:00:00.000Z', 300_000, 100_000, 1000),
        record('r2', '2026-12-09T02:00:00.000Z', 10_000, 8_000, 100),
      ],
    );
    c.write(join(c.archived, `rollout-2026-12-09T00-00-00-${REVIEW}.jsonl`), [
      meta(REVIEW, THREAD),
      turn('codex-auto-review'),
      record('v1', '2026-12-09T03:00:00.000Z', 50, 0, 5),
    ]);
    const usage = readSessionTokens(c.dirs, ['2026-12-09'], TEAM)[AGENT(1)];
    expect(usage?.provider).toBe('codex');
    expect(usage?.days?.['2026-12-09']).toMatchObject({
      input: 200_000 + 2_000 + 50,
      cacheWrite: 0,
      cacheRead: 108_000,
      output: 1105,
      // The review model is not on OpenAI's list.
      unpriced: 1,
    });
    expect(usage?.days?.['2026-12-09']?.dollars).toBeCloseTo(
      (200_000 * 4 + 100_000 * 0.2 + 1000 * 15) / 1e6 +
        (2_000 * 2 + 8_000 * 0.1 + 100 * 10) / 1e6,
      6,
    );
    expect(sessionCostReader(c.dirs, TEAM)(AGENT(1))).toMatchObject({
      status: 'ok',
      amount: 0.852788,
      estimated: true,
      unpriced: 1,
    });
  });

  test.each([
    ['codex-auto-review', 'gpt-6.2-sol'],
    ['codex-auto-review', 'codex-auto-review'],
    ['gpt-6.2-sol', 'unknown-child'],
  ])(
    'rejects incomplete pricing for parent %s and child %s',
    (parent, child) => {
      const c = codexHome();
      for (const [id, model] of [
        [THREAD, parent],
        [REVIEW, child],
      ] as const) {
        c.write(join(c.archived, `rollout-2026-12-09T00-00-00-${id}.jsonl`), [
          meta(id, THREAD),
          turn(model),
          record(id, '2026-12-09T03:00:00.000Z', 50, 0, 5),
        ]);
      }
      expect(sessionCostReader(c.dirs, TEAM)(AGENT(1))).toEqual({
        status: 'unavailable',
        reason: 'unpriced-model',
        retryable: false,
      });
    },
  );

  test('a rollout from before the records is read from its running total', () => {
    const total = (ts: string, input: number, cached: number, output: number) =>
      codexLine({
        timestamp: ts,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: input,
              cached_input_tokens: cached,
              output_tokens: output,
            },
          },
        },
      });
    const c = codexHome();
    c.write(
      join(
        c.dirs.codexSessionsDir,
        '2026',
        '12',
        '09',
        `rollout-2026-12-09T00-00-00-${THREAD}.jsonl`,
      ),
      [
        meta(THREAD, THREAD),
        turn('gpt-6.2-sol'),
        total('2026-12-08T23:00:00.000Z', 1000, 0, 10),
        total('2026-12-09T01:00:00.000Z', 3000, 1500, 30),
        // The same total again (a rate-limit update) adds nothing.
        total('2026-12-09T01:00:01.000Z', 3000, 1500, 30),
      ],
    );
    expect(
      readSessionTokens(c.dirs, ['2026-12-09'], TEAM)[AGENT(1)]?.days?.[
        '2026-12-09'
      ],
    ).toMatchObject({ input: 500, cacheRead: 1500, output: 20 });
  });

  test('a session whose own rollout Codex deleted is not readable, whatever its review threads left', () => {
    const c = codexHome();
    c.write(join(c.archived, `rollout-2026-12-09T00-00-00-${REVIEW}.jsonl`), [
      meta(REVIEW, THREAD),
      turn('codex-auto-review'),
      record('v1', '2026-12-09T03:00:00.000Z', 50, 0, 5),
    ]);
    expect(readSessionTokens(c.dirs, ['2026-12-09'], TEAM)[AGENT(1)]).toEqual({
      role: 'reviewer',
      provider: 'codex',
      unreadable: { reason: 'rollout missing', days: ['2026-12-09'] },
    });
  });
});

describe('dated list prices', () => {
  test('a request is priced at the card in effect on its UTC day, on each side of a change', () => {
    for (const model of ['gemini-3.6-flash', 'gemini-3.8-flash']) {
      for (const price of [listPrice, standardListPrice]) {
        expect(price(model, MILLION_TOKENS, '2026-12-31')).toBeCloseTo(
          FLASH_2026,
          9,
        );
        expect(price(model, MILLION_TOKENS, '2027-01-01')).toBeCloseTo(
          FLASH_2027,
          9,
        );
        expect(price(model, MILLION_TOKENS, '2027-06-30')).toBeCloseTo(
          FLASH_2027,
          9,
        );
      }
      // A cache write is priced as input, on the same card.
      expect(
        listPrice(
          model,
          { ...MILLION_TOKENS, input: 0, read: 0, output: 0, write5m: 1e6 },
          '2027-01-01',
        ),
      ).toBeCloseTo(1.5, 9);
    }
  });

  test('every later card is dated by a UTC day, oldest first, and has its own rates', () => {
    for (const [model, price] of Object.entries(PRICES)) {
      let previous = '';
      for (const card of price.later ?? []) {
        expect(card.from, model).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(
          new Date(`${card.from}T00:00:00Z`).toISOString().slice(0, 10),
        ).toBe(card.from);
        expect(card.from > previous, model).toBe(true);
        previous = card.from;
      }
    }
  });

  test('a time has a UTC day only within years 0000 to 9999', () => {
    expect(utcDayOf(Date.parse('2027-01-01T00:00:00Z'))).toBe('2027-01-01');
    expect(utcDayOf(Date.parse('2026-12-31T23:59:59.999Z'))).toBe('2026-12-31');
    expect(utcDayOf(Date.parse('+010000-01-01T00:00:00Z'))).toBeUndefined();
    expect(utcDayOf(Number.NaN)).toBeUndefined();
    expect(utcDayOf(9e15)).toBeUndefined();
  });

  test('a day that is not a UTC date is refused, not priced on some card', () => {
    expect(() =>
      listPrice('gemini-3.6-flash', MILLION_TOKENS, '2027-01-01T00:00:00Z'),
    ).toThrow(/UTC date/);
    expect(() =>
      standardListPrice('claude-opus-5-5', MILLION_TOKENS, ''),
    ).toThrow(/UTC date/);
  });

  test('a Claude transcript’s requests are priced on their timestamps’ days', () => {
    const file = transcript([
      line({
        id: 'a',
        ts: '2026-12-31T23:59:59.999Z',
        model: 'gemini-3.8-flash',
        ...MILLION,
      }),
      line({
        id: 'b',
        ts: '2027-01-01T00:00:00.000Z',
        model: 'gemini-3.8-flash',
        ...MILLION,
      }),
    ]);
    const usage = readUsage([file], null);
    expect(usage['2026-12-31']?.dollars).toBeCloseTo(FLASH_2026, 6);
    expect(usage['2027-01-01']?.dollars).toBeCloseTo(FLASH_2027, 6);
  });

  test('a Codex rollout’s responses, and its running totals, are priced on their timestamps’ days', () => {
    const usageOf = (input: number, cached: number, output: number) => ({
      input_tokens: input,
      cached_input_tokens: cached,
      cache_write_input_tokens: 0,
      output_tokens: output,
    });
    const context = JSON.stringify({
      timestamp: '2026-12-31T00:00:00.000Z',
      type: 'turn_context',
      payload: { model: 'gemini-3.6-flash' },
    });
    const dir = testTempDir('dated-codex-');
    const records = join(dir, 'records.jsonl');
    writeFileSync(
      records,
      [
        context,
        ...[
          ['r1', '2026-12-31T23:59:59.000Z'],
          ['r2', '2027-01-01T00:00:00.000Z'],
        ].map(([id, timestamp]) =>
          JSON.stringify({
            timestamp,
            type: 'token_usage_record',
            payload: { response_id: id, usage: usageOf(2e6, 1e6, 1e6) },
          }),
        ),
      ].join('\n'),
    );
    const totals = join(dir, 'totals.jsonl');
    writeFileSync(
      totals,
      [
        context,
        ...[
          ['2026-12-31T23:59:59.000Z', 1],
          ['2027-01-01T00:00:01.000Z', 2],
        ].map(([timestamp, n]) =>
          JSON.stringify({
            timestamp,
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: usageOf(
                  2e6 * Number(n),
                  1e6 * Number(n),
                  1e6 * Number(n),
                ),
              },
            },
          }),
        ),
      ].join('\n'),
    );
    for (const file of [records, totals]) {
      const usage = readCodexUsage([file], null);
      expect(usage['2026-12-31']?.dollars, file).toBeCloseTo(FLASH_2026, 6);
      expect(usage['2027-01-01']?.dollars, file).toBeCloseTo(FLASH_2027, 6);
    }
  });

  test('a standalone session’s tokens are priced on the day they are kept under, and a CLI’s own cost is kept', () => {
    const totals = {
      input: 1_000_000,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      cacheRead: 1_000_000,
      output: 1_000_000,
    };
    const usage = standaloneUsage(
      {
        tokens: {
          '2026-12-31': { 'gemini-3.6-flash': totals },
          '2027-01-01': {
            'gemini-3.6-flash': totals,
            'claude-opus-5-5': { ...totals, costUsd: 0.5 },
          },
          // No day a turn ran on: left out, not priced.
          'not-a-day': { 'gemini-3.6-flash': totals },
        },
      },
      null,
    );
    expect(Object.keys(usage).sort()).toEqual(['2026-12-31', '2027-01-01']);
    expect(usage['2026-12-31']?.dollars).toBeCloseTo(FLASH_2026, 6);
    expect(usage['2027-01-01']?.dollars).toBeCloseTo(FLASH_2027 + 0.5, 6);
  });
});

describe('sessionCostReader', () => {
  test('reads Claude, Antigravity, Codex, and standalone costs and classifies unavailable reasons', () => {
    const h = home();
    const conversations = join(dirname(h.dirs.agentsDir), 'conversations');
    mkdirSync(conversations, { recursive: true });
    const standaloneHome = testTempDir('session-cost-standalone-');
    const dirs = {
      ...h.dirs,
      antigravityDirs: [conversations],
      standaloneHome,
    };

    // 1. Claude session with plugin persistence and transcript.
    const claudeAgent = AGENT(1);
    const claudeSession = '11111111-1111-4111-8111-111111111111';
    writeFileSync(
      join(dirs.agentsDir, 'folder', `${claudeAgent}.json`),
      JSON.stringify({
        id: claudeAgent,
        provider: 'claude',
        cwd: CWD,
        config: { model: 'claude-opus-5-6' },
        labels: { team: TEAM, role: 'reviewer' },
        createdAt: '2026-12-31T04:46:00.000Z',
        persistence: {
          metadata: {
            pluginProviderPersistence: { data: { sessionId: claudeSession } },
          },
        },
      }),
    );
    h.write(join(dirs.projectsDir, MANGLED, `${claudeSession}.jsonl`), [
      line({
        id: 'm-claude',
        ts: '2026-12-31T04:48:00.000Z',
        model: 'claude-opus-5-6',
        input: 500_000,
        output: 50_000,
      }),
    ]);

    // 2. Antigravity session with SQLite conversation database.
    const agAgent = AGENT(2);
    const agCascade = '22222222-2222-4222-8222-222222222222';
    writeFileSync(
      join(dirs.agentsDir, 'folder', `${agAgent}.json`),
      JSON.stringify({
        id: agAgent,
        provider: 'antigravity',
        config: { model: 'claude-opus-5-5' },
        labels: { team: TEAM, role: 'reviewer' },
        createdAt: '2026-12-31T04:50:00.000Z',
        persistence: {
          sessionId: 'opaque',
          metadata: {
            pluginProviderPersistence: { data: { sessionId: agCascade } },
          },
        },
      }),
    );
    const db = new DatabaseSync(join(conversations, `${agCascade}.db`));
    db.exec(
      'CREATE TABLE steps (idx integer PRIMARY KEY, metadata blob); CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob);',
    );
    db.prepare('INSERT INTO steps VALUES (?, ?)').run(
      0,
      pb([1, pb([1, Date.parse('2026-12-31T04:51:00Z') / 1000], [2, 0])]),
    );
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      pb([
        1,
        pb(
          [3, 1402],
          [4, pb([1, 1402], [2, 500_000], [3, 50_000], [5, 0])],
          [19, 'claude-opus-5-5-high'],
          entry('request_id', 'ag-req-1'),
          entry('last_step_index', '0'),
          entry('root_cascade_id', agCascade),
        ),
      ]),
    );
    db.close();

    // 3. Codex session on an unpriced model (codex-auto-review) -> non-retryable.
    const unpricedAgent = AGENT(3);
    const unpricedThread = '33333333-3333-4333-8333-333333333333';
    h.agent(3, {
      provider: 'codex',
      role: 'reviewer',
      session: unpricedThread,
      created: '2026-12-31T04:55:00.000Z',
    });
    h.write(
      join(
        dirs.codexSessionsDir,
        '2026',
        '12',
        '31',
        `rollout-2026-12-31T04-55-00-${unpricedThread}.jsonl`,
      ),
      [
        JSON.stringify({
          timestamp: '2026-12-31T04:55:00.000Z',
          type: 'turn_context',
          payload: { model: 'codex-auto-review' },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T04:56:00.000Z',
          type: 'token_usage_record',
          payload: {
            response_id: 'r-unpriced',
            usage: {
              input_tokens: 1000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 200,
            },
          },
        }),
      ],
    );

    // 3b. Codex session on gpt-6.2-astra -> priced at list price, not unpriced-model.
    const astraAgent = AGENT(10);
    const astraThread = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    writeFileSync(
      join(dirs.agentsDir, 'folder', `${astraAgent}.json`),
      JSON.stringify({
        id: astraAgent,
        provider: 'codex',
        config: { model: 'gpt-6.2-astra' },
        labels: { team: TEAM, role: 'reviewer' },
        createdAt: '2026-12-31T04:55:00.000Z',
        persistence: { sessionId: astraThread },
      }),
    );
    h.write(
      join(
        dirs.codexSessionsDir,
        '2026',
        '12',
        '31',
        `rollout-2026-12-31T04-55-00-${astraThread}.jsonl`,
      ),
      [
        JSON.stringify({
          timestamp: '2026-12-31T04:55:00.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.2-astra' },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T04:56:00.000Z',
          type: 'token_usage_record',
          payload: {
            response_id: 'r-astra',
            usage: {
              input_tokens: 100_000,
              cached_input_tokens: 20_000,
              cache_write_input_tokens: 10_000,
              output_tokens: 10_000,
            },
          },
        }),
      ],
    );

    // 4. Claude session whose transcript is missing -> retryable.
    h.agent(4, {
      provider: 'claude',
      role: 'reviewer',
      session: '44444444-4444-4444-8444-444444444444',
    });

    // 5. Claude session whose transcript exists but has no usage lines yet -> retryable.
    const emptySession = '55555555-5555-4555-8555-555555555555';
    h.agent(5, {
      provider: 'claude',
      role: 'reviewer',
      session: emptySession,
    });
    h.write(join(dirs.projectsDir, MANGLED, `${emptySession}.jsonl`), [user]);

    // 6. Unsupported provider -> non-retryable.
    h.agent(6, { provider: 'devin', role: 'reviewer' });

    // 7. Mixed-model Codex session: unpriced main thread + priced subagent -> unpriced-model.
    const mixedAgent = AGENT(7);
    const mixedMain = '77777777-7777-4777-8777-777777777777';
    const mixedSub = '88888888-8888-4888-8888-888888888888';
    h.agent(7, {
      provider: 'codex',
      role: 'reviewer',
      session: mixedMain,
      created: '2026-12-31T04:55:00.000Z',
    });
    h.write(
      join(
        dirs.codexSessionsDir,
        '2026',
        '12',
        '31',
        `rollout-2026-12-31T04-55-00-${mixedMain}.jsonl`,
      ),
      [
        JSON.stringify({
          timestamp: '2026-12-31T04:55:00.000Z',
          type: 'session_meta',
          payload: { id: mixedMain, session_id: mixedMain },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T04:55:00.000Z',
          type: 'turn_context',
          payload: { model: 'codex-auto-review' },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T04:56:00.000Z',
          type: 'token_usage_record',
          payload: {
            response_id: 'r-mixed-main',
            usage: {
              input_tokens: 1000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 200,
            },
          },
        }),
      ],
    );
    h.write(
      join(
        dirs.codexSessionsDir,
        '2026',
        '12',
        '31',
        `rollout-2026-12-31T04-56-00-${mixedSub}.jsonl`,
      ),
      [
        JSON.stringify({
          timestamp: '2026-12-31T04:56:00.000Z',
          type: 'session_meta',
          payload: { id: mixedSub, session_id: mixedMain },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T04:56:00.000Z',
          type: 'turn_context',
          payload: { model: 'gpt-6.2-sol' },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T04:57:00.000Z',
          type: 'token_usage_record',
          payload: {
            response_id: 'r-mixed-sub',
            usage: {
              input_tokens: 100_000,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 10_000,
            },
          },
        }),
      ],
    );

    // 8. Paseo session from another team -> team-mismatch.
    h.agent(8, {
      provider: 'claude',
      team: 'other-team',
      role: 'reviewer',
      session: claudeSession,
    });

    // 9. Standalone mixed-model session (priced + unpriced) and cross-team standalone session.
    const store = createSessionStore({ home: standaloneHome });
    const standaloneMixed = '99999999-9999-4999-8999-999999999991';
    const standaloneOtherTeam = '99999999-9999-4999-8999-999999999992';
    const baseStandalone = {
      version: 1 as const,
      role: 'reviewer',
      entry: { provider: 'claude', model: 'claude-opus-5-6' },
      cwd: CWD,
      env: {},
      provider: { sessionId: claudeSession, started: true },
      status: 'archived' as const,
      turns: 1,
      createdAt: '2026-12-31T04:46:00.000Z',
      updatedAt: '2026-12-31T04:50:00.000Z',
      lastActivityAt: '2026-12-31T04:50:00.000Z',
    };
    store.create({
      ...baseStandalone,
      id: standaloneMixed,
      labels: { team: TEAM, role: 'reviewer' },
      costUsd: 0.5,
      tokens: {
        '2026-12-31': {
          'claude-opus-5-6': {
            input: 10_000,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            cacheRead: 0,
            output: 1000,
            costUsd: 0.5,
          },
          'codex-auto-review': {
            input: 10_000,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            cacheRead: 0,
            output: 1000,
          },
        },
      },
    });
    store.create({
      ...baseStandalone,
      id: standaloneOtherTeam,
      labels: { team: 'other-team', role: 'reviewer' },
      costUsd: 1.25,
    });

    const read = sessionCostReader(dirs, TEAM);
    expect(read(claudeAgent, Date.parse('2026-12-31T04:46:00Z'))).toEqual({
      status: 'ok',
      amount: 3,
      provider: 'claude',
      estimated: false,
      model: 'claude-opus-5-6',
      created: '2026-12-31T04:46:00.000Z',
      unpriced: 0,
    });
    expect(read(agAgent, Date.parse('2026-12-31T04:50:00Z'))).toEqual({
      status: 'ok',
      amount: 3,
      provider: 'antigravity',
      estimated: true,
      model: 'claude-opus-5-5',
      created: '2026-12-31T04:50:00.000Z',
      unpriced: 0,
    });
    expect(read(unpricedAgent)).toEqual({
      status: 'unavailable',
      reason: 'unpriced-model',
      retryable: false,
    });
    // 70k uncached input ($0.56) + 20k cached ($0.008) + 10k 30m write ($0.10) + 10k output ($0.40) = $1.068.
    expect(read(astraAgent, Date.parse('2026-12-31T04:55:00Z'))).toEqual({
      status: 'ok',
      amount: 1.068,
      provider: 'codex',
      estimated: true,
      model: 'gpt-6.2-astra',
      created: '2026-12-31T04:55:00.000Z',
      unpriced: 0,
    });
    expect(read(mixedAgent, Date.parse('2026-12-31T04:55:00Z'))).toEqual({
      status: 'unavailable',
      reason: 'unpriced-model',
      retryable: false,
    });
    expect(read(standaloneMixed)).toEqual({
      status: 'unavailable',
      reason: 'unpriced-model',
      retryable: false,
    });
    expect(read(AGENT(8))).toEqual({
      status: 'unavailable',
      reason: 'team-mismatch',
      retryable: false,
    });
    expect(read(standaloneOtherTeam)).toEqual({
      status: 'unavailable',
      reason: 'team-mismatch',
      retryable: false,
    });
    expect(read(AGENT(4))).toEqual({
      status: 'unavailable',
      reason: 'transcript-missing',
      retryable: true,
    });
    expect(read(AGENT(5))).toEqual({
      status: 'unavailable',
      reason: 'no-usage-recorded',
      retryable: true,
    });
    expect(read(AGENT(6))).toEqual({
      status: 'unavailable',
      reason: 'unsupported-provider-devin',
      retryable: false,
    });

    // 7. Missing Paseo store -> non-retryable store-unavailable.
    const emptyRead = sessionCostReader(
      {
        ...dirs,
        agentsDir: join(testTempDir('no-paseo-store-'), 'agents'),
      },
      TEAM,
    );
    expect(emptyRead(claudeAgent)).toEqual({
      status: 'unavailable',
      reason: 'store-unavailable',
      retryable: false,
    });
  });
});
