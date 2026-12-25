import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  cannotStart,
  currentProviders,
  PROVIDERS_FRESH_MS,
  readProviders,
  RUNTIME_PROVIDERS_FILE,
} from '../runtime-providers.ts';
import { createPaseoRuntime, RuntimeError } from '../runtime/index.ts';
import type { AgentRuntime, ProviderInfo } from '../runtime/index.ts';

const NOW = new Date('2026-12-25T10:00:00Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);

const LIST = [
  { provider: 'claude', status: 'available', enabled: 'Enabled' },
  { provider: 'antigravity', status: 'unavailable', enabled: 'Enabled' },
];

const paseo = (answer: () => unknown) =>
  createPaseoRuntime(() => {
    const body = answer();
    return body instanceof Error
      ? { code: 1, stdout: '', stderr: body.message }
      : { code: 0, stdout: JSON.stringify(body), stderr: '' };
  });

describe('the providers the runtime can start', () => {
  test('a reading is taken from the runtime and kept, private, for the status report', () => {
    const root = testTempDir('runtime-providers-');
    const reading = currentProviders(
      paseo(() => LIST),
      root,
      NOW,
    );
    expect(reading).toEqual({
      kind: 'paseo',
      observedAt: NOW.toISOString(),
      providers: [
        { provider: 'claude', available: true },
        {
          provider: 'antigravity',
          available: false,
          reason: 'Paseo reports it unavailable',
        },
      ],
    });
    const file = join(root, RUNTIME_PROVIDERS_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readProviders(root, later(60_000))).toEqual(reading);
  });

  test('when the runtime cannot answer, the kept reading stands in while fresh, then nothing does', () => {
    const root = testTempDir('runtime-providers-');
    const kept = currentProviders(
      paseo(() => LIST),
      root,
      NOW,
    );
    const down = paseo(() => new Error('daemon is not running'));
    expect(currentProviders(down, root, later(PROVIDERS_FRESH_MS))).toEqual(
      kept,
    );
    expect(
      currentProviders(down, root, later(PROVIDERS_FRESH_MS + 1)),
    ).toBeNull();
    // A reading from the future (a clock moved back) is not taken either.
    expect(readProviders(root, later(-1))).toBeNull();
  });

  test('a dry run reads the runtime but keeps nothing', () => {
    const root = testTempDir('runtime-providers-');
    expect(
      currentProviders(
        paseo(() => LIST),
        root,
        NOW,
        { keep: false },
      )?.providers,
    ).toHaveLength(2);
    expect(existsSync(join(root, RUNTIME_PROVIDERS_FILE))).toBe(false);
  });

  test('an unreadable or malformed kept reading is none', () => {
    const root = testTempDir('runtime-providers-');
    const file = join(root, RUNTIME_PROVIDERS_FILE);
    const valid = {
      kind: 'paseo',
      observedAt: NOW.toISOString(),
      providers: [{ provider: 'claude', available: true }],
    };
    for (const body of [
      'not json',
      JSON.stringify([]),
      JSON.stringify({ ...valid, kind: 'other' }),
      JSON.stringify({ ...valid, observedAt: 'yesterday' }),
      JSON.stringify({ ...valid, providers: [{ provider: 'Claude Code' }] }),
      JSON.stringify({
        ...valid,
        providers: [{ provider: 'claude', available: 'yes' }],
      }),
      JSON.stringify({
        ...valid,
        providers: [{ provider: 'claude', available: false, reason: 'a\nb' }],
      }),
    ]) {
      writeFileSync(file, body);
      expect(readProviders(root, NOW)).toBeNull();
    }
    writeFileSync(file, JSON.stringify(valid));
    expect(readProviders(root, NOW)).toEqual(valid);
  });

  test('a provider entry the runtime returns in another shape is left out of the reading', () => {
    const root = testTempDir('runtime-providers-');
    const odd: AgentRuntime = {
      ...paseo(() => []),
      providers: () =>
        [
          { provider: 'claude', available: true },
          { provider: 'codex', available: false, reason: 'x'.repeat(500) },
        ] as ProviderInfo[],
    };
    expect(currentProviders(odd, root, NOW)?.providers).toEqual([
      { provider: 'claude', available: true },
    ]);
    const failing: AgentRuntime = {
      ...odd,
      providers: () => {
        throw new RuntimeError('not implemented', {
          reason: 'not-implemented',
        });
      },
    };
    expect(
      currentProviders(failing, testTempDir('runtime-providers-'), NOW),
    ).toBeNull();
  });

  test('cannotStart says why for an unavailable or unlisted provider, and nothing without a reading', () => {
    const reading = {
      kind: 'paseo' as const,
      observedAt: NOW.toISOString(),
      providers: [
        { provider: 'claude', available: true },
        { provider: 'codex', available: false, reason: 'disabled in Paseo' },
        { provider: 'gemini', available: false },
      ],
    };
    expect(cannotStart(reading, { provider: 'claude' })).toBeNull();
    expect(cannotStart(reading, { provider: 'codex' })).toBe(
      'the paseo runtime cannot start codex: disabled in Paseo',
    );
    expect(cannotStart(reading, { provider: 'gemini' })).toBe(
      'the paseo runtime cannot start gemini',
    );
    expect(cannotStart(reading, { provider: 'antigravity' })).toBe(
      'the paseo runtime has no antigravity provider',
    );
    expect(cannotStart(null, { provider: 'codex' })).toBeNull();
    expect(
      cannotStart({ ...reading, providers: [] }, { provider: 'codex' }),
    ).toBeNull();
  });
});
