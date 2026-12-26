// `crewmill chat`: the owner's terminal front end over a standalone session's
// inbox and turns (step D6 of docs/plans/easy-setup-and-runtimes.md). The feed
// reads a turn's output as its CLI writes it; the command sends the owner's
// lines to the roster's session and shows the reply as it streams, with the
// real supervisor running a stand-in `claude`.
import { type ChildProcess, spawn } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { createChatFeed, historyEntries, runChat } from '../chat.ts';
import { factoryPaths } from '../log.ts';
import { PROJECT } from '../project.ts';
import { BEGIN, END } from '../roster.ts';
import { realRunner, type Runner } from '../runner.ts';
import { writeInstallationSettings } from '../runtime/settings.ts';
import { claudeFeedItems } from '../runtime/standalone/claude.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { Supervisor } from '../runtime/standalone/supervisor.ts';
import { projectFixture } from './project-fixture.ts';

const ENTRY = { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' };

const line = (event: unknown) => `${JSON.stringify(event)}\n`;
const text = (value: string) =>
  line({
    type: 'assistant',
    message: { content: [{ type: 'text', text: value }] },
  });
const tool = (name: string, input: Record<string, unknown>) =>
  line({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 't1', name, input }] },
  });

// A stand-in CLI that streams: a first text and a tool call at once, the
// reply a moment later, then its result. It ends no turn before the file
// `release` exists, so a test decides when the first turn may end.
const streamingClaude = (release: string) => `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const prompt = fs.readFileSync(0, 'utf8');
const id = flag('--resume') || flag('--session-id');
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
out({ type: 'system', subtype: 'init', session_id: id, mcp_servers: [] });
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'working on it' }] } });
out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'git status' } }] } });
const end = () => {
  if (!fs.existsSync(${JSON.stringify(release)})) return setTimeout(end, 10);
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'reply: ' + prompt.trim() }] } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: id, total_cost_usd: flag('--resume') ? 0.5 : 0.25, result: 'done' });
};
setTimeout(end, 700);
`;

/** Wait until `done` holds, polling, for up to 10 seconds. */
async function until(done: () => boolean) {
  for (const deadline = Date.now() + 10_000; !done();) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A standalone installation with a project checkout and a seated lead. */
function installation() {
  const root = realpathSync(testTempDir('chat-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const checkout = projectFixture(join(root, 'product'));
  writeInstallationSettings(home, { runtime: 'standalone' }, { VITEST: '1' });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
    FACTORY_HOME: home,
    FACTORY_PRODUCT_DIR: checkout,
  };
  const runtime = createStandaloneRuntime({ home, run: realRunner, env });
  const lead = runtime.start({
    role: 'lead',
    entry: ENTRY,
    workspace: { folder: checkout },
    labels: { team: PROJECT.team, role: 'lead', phase: '2' },
    prompt: 'You are the lead.',
    interactive: true,
  }).id!;
  writeFileSync(
    join(home, 'roster.md'),
    [
      '## Roster',
      BEGIN,
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${lead} | Claude |`,
      END,
      '',
    ].join('\n'),
  );
  const store = createSessionStore({ home, env });
  return { root, home, checkout, env, runtime, lead, store };
}

describe('the chat feed', () => {
  test('shows each turn’s messages, then its output line by line as the CLI writes it, then how it ended', () => {
    const t = installation();
    const sent = ['what is left?'];
    t.store.enqueue(t.lead, 'WATCH: main is red', 'queue');
    t.store.enqueue(t.lead, 'what is left?', 'steer');
    const feed = createChatFeed({
      store: t.store,
      id: t.lead,
      name: 'lead',
      sent,
    });
    expect(feed.poll()).toEqual([]);
    t.store.claim(t.lead, 1);
    t.store.update(t.lead, (record) => ({
      ...record,
      status: 'running',
      turn: {
        n: 1,
        pid: 1,
        startedAt: '2026-12-25T10:00:00Z',
        deadline: '2026-12-25T14:00:00Z',
      },
    }));
    const output = join(t.store.turnPath(t.lead, 1), 'output.jsonl');
    // The first line whole, the second only half written so far.
    const second = tool('Bash', { command: 'gh pr list' });
    writeFileSync(
      output,
      line({ type: 'system', subtype: 'init' }) +
        text('Looking.') +
        second.slice(0, 20),
    );
    // The owner's line was steered ahead of the queued notice.
    expect(feed.poll()).toEqual([
      { kind: 'turn', lines: ['── turn 1 ──'] },
      { kind: 'message', lines: ['you: what is left?'] },
      { kind: 'message', lines: ['» You are the lead.'] },
      { kind: 'message', lines: ['» WATCH: main is red'] },
      { kind: 'text', lines: ['lead: Looking.'] },
    ]);
    expect(sent).toEqual([]);
    appendFileSync(output, second.slice(20) + text('Two pulls.\nBoth green.'));
    expect(feed.poll()).toEqual([
      { kind: 'tool', lines: ['  · Bash gh pr list'] },
      { kind: 'text', lines: ['lead: Two pulls.', '  Both green.'] },
    ]);
    expect(feed.poll()).toEqual([]);
    t.store.update(t.lead, (record) => {
      const next = { ...record, status: 'idle' as const, turns: 1 };
      delete next.turn;
      next.lastTurn = {
        n: 1,
        outcome: 'completed',
        endedAt: '2026-12-25T10:01:00Z',
        costUsd: 0.123,
      };
      return next;
    });
    expect(feed.poll()).toEqual([
      { kind: 'ended', lines: ['── turn 1 completed, $0.12 ──'] },
    ]);
    expect(feed.poll()).toEqual([]);
    // A later look shows the history without its tool calls.
    const again = createChatFeed({
      store: t.store,
      id: t.lead,
      name: 'lead',
      sent: [],
    });
    expect(historyEntries(again.poll(), 3)).toEqual([
      { kind: 'text', lines: ['lead: Looking.'] },
      { kind: 'text', lines: ['lead: Two pulls.', '  Both green.'] },
      { kind: 'ended', lines: ['── turn 1 completed, $0.12 ──'] },
    ]);
  });

  test('names a held, failed or archived session once', () => {
    const t = installation();
    const feed = createChatFeed({
      store: t.store,
      id: t.lead,
      name: 'lead',
      sent: [],
    });
    t.store.update(t.lead, (record) => ({
      ...record,
      held: 'the claude CLI is not installed',
    }));
    expect(feed.poll()).toEqual([
      {
        kind: 'state',
        lines: [
          'lead is held: the claude CLI is not installed; no turn starts until it is resumed',
        ],
      },
    ]);
    expect(feed.poll()).toEqual([]);
    t.store.update(t.lead, (record) => ({ ...record, status: 'archived' }));
    expect(feed.poll()).toEqual([
      { kind: 'state', lines: ['lead is archived'] },
    ]);
    expect(feed.poll()).toEqual([]);
    expect(feed.poll()).toEqual([]);
  });

  test('reads a turn by its session’s provider, one reader across polls', () => {
    const t = installation();
    t.store.update(t.lead, (record) => ({
      ...record,
      entry: { provider: 'codex', model: 'gpt-6.2-sol', mode: 'auto' },
    }));
    const feed = createChatFeed({
      store: t.store,
      id: t.lead,
      name: 'lead',
      sent: [],
    });
    t.store.claim(t.lead, 1);
    t.store.update(t.lead, (record) => ({
      ...record,
      status: 'running',
      turn: {
        n: 1,
        pid: 1,
        startedAt: '2026-12-25T10:00:00Z',
        deadline: '2026-12-25T14:00:00Z',
      },
    }));
    const output = join(t.store.turnPath(t.lead, 1), 'output.jsonl');
    const command = {
      id: 'item_1',
      type: 'command_execution',
      command: 'gh pr list',
    };
    writeFileSync(
      output,
      line({ type: 'thread.started', thread_id: 'x' }) +
        line({ type: 'item.started', item: command }),
    );
    expect(feed.poll().slice(-1)).toEqual([
      { kind: 'tool', lines: ['  · command_execution gh pr list'] },
    ]);
    // The same command completing is not shown again.
    appendFileSync(
      output,
      line({ type: 'item.completed', item: { ...command, exit_code: 0 } }) +
        line({
          type: 'item.completed',
          item: { id: 'item_2', type: 'agent_message', text: 'Two pulls.' },
        }),
    );
    expect(feed.poll()).toEqual([
      { kind: 'text', lines: ['lead: Two pulls.'] },
    ]);
  });

  test('Claude Code’s stream shows its text and its tool calls by their main input', () => {
    expect(
      claudeFeedItems(
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Reading it.' },
              { type: 'tool_use', name: 'Read', input: { file_path: '/a.md' } },
              { type: 'tool_use', name: 'TodoWrite', input: { todos: [] } },
            ],
          },
        }),
      ),
    ).toEqual([
      { kind: 'text', text: 'Reading it.' },
      { kind: 'tool', name: 'Read', detail: '/a.md' },
      { kind: 'tool', name: 'TodoWrite' },
    ]);
    expect(claudeFeedItems('{"type":"result"}')).toEqual([]);
    expect(claudeFeedItems('not json')).toEqual([]);
  });
});

describe('crewmill chat', () => {
  test('sends the owner’s line to the lead and shows the reply as it streams, with no Paseo', async () => {
    const t = installation();
    const bin = join(t.root, 'bin');
    mkdirSync(bin);
    const claude = join(bin, 'claude');
    const release = join(t.root, 'release');
    standIn(claude, streamingClaude(release));
    // A `paseo` that fails the test if anything runs it.
    standIn(
      join(bin, 'paseo'),
      `#!/bin/sh\necho "$@" >> '${join(t.root, 'paseo-called')}'\nexit 1\n`,
    );
    const supervisor = new Supervisor({
      home: t.home,
      env: t.env,
      command: () => claude,
      say: () => {},
    });
    const stop = new AbortController();
    const supervising = supervisor.run({
      intervalMs: 100,
      signal: stop.signal,
    });
    let chat: ChildProcess | undefined;
    try {
      const cli = resolve(import.meta.dirname, '../factory.ts');
      const child = spawn(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          cli,
          'chat',
          'lead',
        ],
        {
          env: { ...t.env, PATH: `${bin}:${process.env.PATH}` },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      chat = child;
      // Listened for at once: the chat may end while the test still waits.
      const closed = new Promise<number | null>((done) =>
        child.on('close', done),
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
      // The two lines reach the inbox apart, as from a loaded runner, the
      // second past the stand-in's 700 ms, and the first turn ends only once
      // both wait there: they join the next turn however long they take.
      child.stdin.write('hello lead\n');
      await until(() => t.store.inbox(t.lead).length === 1);
      await new Promise((resolve) => setTimeout(resolve, 800));
      child.stdin.end('what is next? \\\nand after that?\n');
      await until(() => t.store.inbox(t.lead).length === 2);
      writeFileSync(release, '');
      const code = await closed;
      expect([code, stderr]).toEqual([0, '']);
      const shown = stdout.split('\n');
      expect(shown[0]).toBe(
        `chatting with lead ${t.lead.slice(0, 8)} (claude/claude-opus-5-5) in ${t.checkout}`,
      );
      // The first prompt's turn, then the owner's two messages in one turn.
      // Each in this order, each after the one before.
      let from = 0;
      for (const wanted of [
        '» You are the lead.',
        '── turn 2 ──',
        'you: hello lead',
        'you: what is next? ',
        '  and after that?',
        'lead: working on it',
        '  · Bash git status',
        'lead: reply: hello lead',
        '── turn 2 completed, $0.25 ──',
      ]) {
        const index = shown.indexOf(wanted, from);
        expect(index, `${wanted}\n---\n${stdout}`).toBeGreaterThan(0);
        from = index + 1;
      }
      expect(stdout).toContain('sent to lead');
      // Both lines reached the lead's inbox as one turn, from the owner's shell.
      expect(t.store.turnMessages(t.lead, 2).map((one) => one.text)).toEqual([
        'hello lead',
        'what is next? \nand after that?',
      ]);
      expect(
        realRunner('test', ['-e', join(t.root, 'paseo-called')]).code,
      ).toBe(1);
    } finally {
      // A test that failed first leaves neither the stand-in nor the chat running.
      writeFileSync(release, '');
      if (chat?.exitCode === null) chat.kill();
      stop.abort();
      await supervising;
    }
  }, 60_000);

  test('shows a turn’s escape sequences as text, never as terminal controls', async () => {
    for (const tty of [false, true]) {
      const t = installation();
      t.store.claim(t.lead, 1);
      t.store.update(t.lead, (record) => ({
        ...record,
        status: 'running',
        turn: {
          n: 1,
          pid: 1,
          startedAt: '2026-12-25T10:00:00Z',
          deadline: '2026-12-25T14:00:00Z',
        },
      }));
      const out: string[] = [];
      const input = new PassThrough();
      const chatting = runChat({
        role: 'lead',
        history: 10,
        paths: factoryPaths(t.env),
        env: t.env,
        run: realRunner,
        input,
        write: (value) => out.push(value),
        tty,
        intervalMs: 10,
      });
      // The turn writes while the chat follows it, then fails.
      writeFileSync(
        join(t.store.turnPath(t.lead, 1), 'output.jsonl'),
        text('\x1b[2Jcleared\rover\u202eright') +
          tool('Bash', { command: 'echo \x1b]0;title\x07' }),
      );
      await until(() => out.join('').includes('· Bash'));
      t.store.update(t.lead, (record) => {
        const next = { ...record, status: 'idle' as const, turns: 1 };
        delete next.turn;
        next.lastTurn = {
          n: 1,
          outcome: 'failed',
          endedAt: '2026-12-25T10:01:00Z',
          costUsd: 0,
          error: 'exit \x1b[31m1',
        };
        return next;
      });
      await until(() => out.join('').includes('turn 1 failed'));
      input.end();
      expect(await chatting).toBe(0);
      const shown = out.join('');
      expect(shown).toContain('lead: \\u001b[2Jcleared\\u000dover\\u202eright');
      expect(shown).toContain('· Bash echo \\u001b]0;title\\u0007');
      expect(shown).toContain('── turn 1 failed: exit \\u001b[31m1 ──');
      // The only escape sequences left are the chat's own: the dim tool and
      // turn lines, and in a terminal the prompt line it draws again.
      // eslint-disable-next-line no-control-regex
      const own = /\x1b\[(?:K|2m|0m)/g;
      // eslint-disable-next-line no-control-regex
      expect(shown.replace(own, '')).not.toMatch(/[\x1b\x07\u202e]/);
    }
  });

  /** Run the chat on lines typed or piped in, ended by `end`: its exit status and what it showed. */
  const chatOn = (t: ReturnType<typeof installation>, tty = false) => {
    const out: string[] = [];
    const input = new PassThrough();
    const exit = runChat({
      role: 'lead',
      history: 0,
      paths: factoryPaths(t.env),
      env: t.env,
      run: realRunner,
      input,
      write: (value) => out.push(value),
      tty,
      intervalMs: 10,
    });
    return { out, input, exit, shown: () => out.join('') };
  };
  /** The lead's first turn has taken its prompt and ended. */
  const firstTurnEnded = (t: ReturnType<typeof installation>) => {
    t.store.claim(t.lead, 1);
    t.store.update(t.lead, (record) => ({
      ...record,
      status: 'idle',
      turns: 1,
      lastTurn: {
        n: 1,
        outcome: 'completed',
        endedAt: '2026-12-25T10:01:00Z',
        costUsd: 0,
      },
    }));
  };

  test('from a pipe, a held session ends the chat with exit 1, and the lines it did not take are named', async () => {
    const t = installation();
    firstTurnEnded(t);
    const chat = chatOn(t);
    chat.input.write('hello lead\n');
    await until(() => chat.shown().includes('sent to lead'));
    // The supervisor could not start its CLI: its turns are held, and the
    // message stays in its inbox.
    t.store.update(t.lead, (record) => ({
      ...record,
      status: 'failed',
      reason: 'the claude CLI is not installed',
      held: 'the claude CLI is not installed',
    }));
    chat.input.end();
    expect(await chat.exit).toBe(1);
    expect(chat.shown()).toContain(
      'lead is held: the claude CLI is not installed; no turn starts until it is resumed',
    );
    expect(chat.shown()).toContain(
      'a line you sent was not taken: lead is held, and its inbox keeps what you sent until it is resumed',
    );
    expect(t.store.waiting(t.lead)).toBeTruthy();
  });

  test('from a pipe, an archived session ends the chat with exit 1', async () => {
    const t = installation();
    firstTurnEnded(t);
    const chat = chatOn(t);
    chat.input.write('hello lead\n');
    await until(() => chat.shown().includes('sent to lead'));
    t.runtime.archive(t.lead);
    chat.input.end();
    expect(await chat.exit).toBe(1);
    expect(chat.shown()).toContain(
      'a line you sent was not taken: lead is archived; send again once the roster names its successor',
    );
  });

  test('a lead replaced before it took the owner’s line says the line was lost, and follows the successor', async () => {
    const t = installation();
    firstTurnEnded(t);
    const chat = chatOn(t, true);
    chat.input.write('hello lead\r');
    await until(() => chat.shown().includes('sent to lead'));
    const next = t.runtime.start({
      role: 'lead',
      entry: ENTRY,
      workspace: { folder: t.checkout },
      labels: { team: PROJECT.team, role: 'lead', phase: '2' },
      prompt: 'You are the next lead.',
      interactive: true,
    }).id!;
    writeFileSync(
      join(t.home, 'roster.md'),
      readFileSync(join(t.home, 'roster.md'), 'utf8').replace(t.lead, next),
    );
    await until(() => chat.shown().includes('the roster moved'));
    chat.input.end();
    expect(await chat.exit).toBe(0);
    expect(chat.shown()).toContain(
      `a line you sent was not taken: ${t.lead.slice(0, 8)} was replaced first, and its inbox went with it; send again`,
    );
    expect(chat.shown()).toContain(
      `lead is now ${next.slice(0, 8)} (the roster moved from ${t.lead.slice(0, 8)})`,
    );
  });

  test('from a pipe, a line the send refuses ends the chat with exit 1', async () => {
    const t = installation();
    firstTurnEnded(t);
    const chat = chatOn(t);
    chat.input.end('-not delivered\n');
    expect(await chat.exit).toBe(1);
    expect(chat.shown()).toContain('the message may not start with "-"');
  });

  test('refuses on Paseo, and without a standalone session on the roster', async () => {
    const t = installation();
    const out: string[] = [];
    const chat = (env: NodeJS.ProcessEnv, run: Runner = realRunner) =>
      runChat({
        role: 'lead',
        history: 5,
        paths: factoryPaths(env),
        env,
        run,
        input: process.stdin,
        write: (value) => out.push(value),
        tty: false,
      });
    const paseoHome = testTempDir('chat-paseo-');
    expect(await chat({ ...t.env, FACTORY_HOME: paseoHome })).toBe(1);
    expect(out.join('')).toContain(
      'the installation runs on the paseo runtime; talk to the lead there',
    );
    out.length = 0;
    writeFileSync(join(t.home, 'roster.md'), '');
    expect(await chat(t.env)).toBe(1);
    expect(out.join('')).toContain(
      'the roster names no standalone lead session',
    );
    out.length = 0;
    expect(
      await runChat({
        role: 'nobody',
        history: 0,
        paths: factoryPaths(t.env),
        env: t.env,
        run: realRunner,
        input: process.stdin,
        write: (value) => out.push(value),
        tty: false,
      }),
    ).toBe(2);
  });
});
