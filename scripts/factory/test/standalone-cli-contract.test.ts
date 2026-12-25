// The CLI contract test (docs/plans/easy-setup-and-runtimes.md, "Risks":
// provider CLIs change their flags or output). It runs the installed provider
// CLIs for real through the standalone supervisor: a session starts, resumes
// with what it was told in its first turn, and is interrupted in the middle of
// a tool, after which the next turn resumes it. It spends a few cents of the
// owner's quota per CLI, so it runs only when asked:
//
//   CREWMILL_CLI_CONTRACT=claude,codex,antigravity pnpm exec vitest run \
//     scripts/factory/test/standalone-cli-contract.test.ts
//
// It prints each CLI's version; once it passes on a version the adapter does
// not know (`crewmill doctor` says so), add that version's `major.minor` line
// to the adapter's `knownVersions`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { realRunner, type Runner } from '../runner.ts';
import type { SessionEntrySpec } from '../runtime/runtime.ts';
import { knownVersion } from '../runtime/standalone/adapter.ts';
import { STANDALONE_ADAPTERS } from '../runtime/standalone/adapters.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import {
  descendants,
  processCommand,
  Supervisor,
} from '../runtime/standalone/supervisor.ts';

const asked = (process.env.CREWMILL_CLI_CONTRACT ?? '')
  .split(',')
  .map((one) => one.trim())
  .filter(Boolean);

/** Each adapter's entry for the run: the routes' mode, a cheap model and effort. */
const ENTRIES: Record<string, SessionEntrySpec> = {
  claude: {
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    thinking: 'low',
    mode: 'auto',
  },
  codex: {
    provider: 'codex',
    model: 'gpt-6.2-sol',
    thinking: 'low',
    mode: 'auto-review',
  },
  antigravity: {
    provider: 'antigravity',
    model: 'gemini-4-neon',
    thinking: 'low',
    mode: 'full-access',
  },
};

// The tests' own HOME is an empty folder; the CLIs' logins are in the real one.
const env: NodeJS.ProcessEnv = { ...process.env, HOME: userInfo().homedir };
const run: Runner = (command, args, options) =>
  realRunner(command, args, { ...options, env: options?.env ?? env });

const WORDS = ['KUMQUAT', 'PERSIMMON', 'TAMARIND', 'LOQUAT', 'RAMBUTAN'];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(
  supervisor: Supervisor,
  done: () => boolean,
  what: string,
  ms = 240_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    supervisor.tick();
    if (done()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

describe.skipIf(asked.length === 0)('the installed provider CLIs', () => {
  test.each(asked)(
    '%s starts, resumes and is interrupted through the supervisor',
    async (provider) => {
      const adapter = STANDALONE_ADAPTERS[provider];
      const entry = ENTRIES[provider];
      if (!adapter || !entry)
        throw new Error(`no standalone adapter for ${provider}`);
      const installed = adapter.version(
        execFileSync(adapter.command, ['--version'], {
          encoding: 'utf8',
          env,
        }),
      );
      console.log(
        `${adapter.command} ${installed}: ${installed && knownVersion(adapter, installed) ? 'known to the adapter' : 'not a version the adapter knows yet'}`,
      );
      expect(adapter.available(run, env)).toEqual({
        available: true,
      });

      const root = realpathSync(testTempDir('standalone-cli-contract-'));
      const home = join(root, 'home');
      const work = join(root, 'work');
      mkdirSync(home);
      mkdirSync(work);
      execFileSync('git', ['init', '-q'], { cwd: work });
      const lines: string[] = [];
      const supervisor = new Supervisor({
        home,
        env,
        say: (line) => lines.push(line),
      });
      const runtime = createStandaloneRuntime({ home, run, env });
      const store = createSessionStore({ home, env });
      const word = WORDS[Math.floor(Math.random() * WORDS.length)]!;
      const text = (n: number) =>
        runtime
          .logs(id, 100)
          .messages.filter(
            (message) =>
              message.type === 'assistant_message' &&
              message.id.startsWith(`${n}-`),
          )
          .map((message) => message.text)
          .join('\n');
      const ended = (n: number) => () => {
        const record = store.read(id);
        return record.turns === n && !record.turn;
      };

      // Start: the first turn names (or takes) the provider's session.
      const id = runtime.start({
        role: 'contract',
        entry,
        workspace: work,
        prompt: `Remember the word ${word}. Reply with the single word OK and nothing else.`,
      }).id!;
      await until(supervisor, ended(1), 'the first turn');
      const first = store.read(id);
      expect(first.lastTurn, first.lastTurn?.error).toMatchObject({
        n: 1,
        outcome: 'completed',
      });
      expect(first.provider.started).toBe(true);
      expect(first.provider.sessionId).toMatch(/^[0-9a-f-]{36}$/);

      // Resume: the second turn is the same provider session.
      runtime.send(
        id,
        'Which word did I ask you to remember? Reply with that word only.',
      );
      await until(supervisor, ended(2), 'the resumed turn');
      expect(
        store.read(id).lastTurn,
        store.read(id).lastTurn?.error,
      ).toMatchObject({
        n: 2,
        outcome: 'completed',
      });
      expect(text(2).toUpperCase()).toContain(word);
      expect(store.read(id).provider.sessionId).toBe(first.provider.sessionId);

      // Interrupt: a turn stopped in the middle of a tool, and the next turn
      // resumes the session after it.
      runtime.send(
        id,
        'Run this shell command and wait for it to finish: sleep 120. Then reply DONE.',
      );
      let tool: number | undefined;
      await until(
        supervisor,
        () => {
          const turn = store.read(id).turn;
          tool = turn
            ? descendants(turn.pid).find((pid) =>
                /\bsleep 120\b/.test(processCommand(pid)),
              )
            : undefined;
          return tool !== undefined;
        },
        'the tool to start',
      );
      runtime.send(
        id,
        'Stop that. Which word did I ask you to remember? Reply with that word only.',
        'interrupt',
      );
      await until(supervisor, ended(4), 'the interrupted turn and the next');
      expect(processCommand(tool!)).not.toMatch(/\bsleep 120\b/);
      expect(readFileSync(store.logPath(id), 'utf8')).toMatch(
        /turn 3 interrupted/,
      );
      const last = store.read(id);
      expect(last.lastTurn, last.lastTurn?.error).toMatchObject({
        n: 4,
        outcome: 'completed',
      });
      expect(last.provider.sessionId).toBe(first.provider.sessionId);
      expect(text(4).toUpperCase()).toContain(word);
      // Every adapter's run prices its turns.
      expect(last.costUsd).toBeGreaterThan(0);
      expect(lines).toEqual([]);
      console.log(
        `${provider}: ${last.turns} turns, $${last.costUsd.toFixed(4)} recorded`,
      );
      runtime.archive(id, { force: true });
    },
    900_000,
  );
});
