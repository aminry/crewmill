import * as keyStore from '../runtime/standalone/gemini-key.ts';
import { writeInstallationSettings } from '../runtime/settings.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { recordedLimits } from '../limit-resume.ts';
import { chmodSync, symlinkSync } from 'node:fs';
import {
  geminiCredentials,
  geminiKeyPresent,
  storeGeminiKey,
} from '../runtime/standalone/gemini-key.ts';
// Exercise the private-file store even on a Mac with a real login keychain.
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  platform: () => 'linux',
}));
// The standalone runtime's Codex and Antigravity adapters
// (docs/plans/easy-setup-and-runtimes.md, "Turns"): each entry mode mapped to
// the CLI's flags, the output read as the real CLIs wrote it, and sessions
// started, resumed and interrupted by the supervisor with stand-ins for
// `codex` and `agy` that answer in their shapes. Neither CLI takes a session
// ID up front: the first turn's output names it, and the next turn resumes it.
import {
  statSync,
  readFileSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { realRunner, type Runner } from '../runner.ts';
import { RuntimeError, type AgentRuntime } from '../runtime/runtime.ts';
import { knownVersion } from '../runtime/standalone/adapter.ts';
import {
  antigravityAdapter,
  antigravityFeedReader,
  antigravityServersRefusal,
  antigravityTurnArgs,
  antigravityTurnInput,
  readAntigravityOutput,
} from '../runtime/standalone/antigravity.ts';
import {
  neededCommands,
  runtimeCommands,
} from '../runtime/standalone/adapters.ts';
import {
  codexAdapter,
  codexFeedReader,
  codexTurnArgs,
  readCodexOutput,
} from '../runtime/standalone/codex.ts';
import {
  geminiAdapter,
  geminiFeedReader,
  geminiWorkspaceRefusal,
  geminiSystemFiles,
  geminiSystemFilesRefusal,
  geminiTurnArgs,
  geminiTurnEnv,
  readGeminiOutput,
} from '../runtime/standalone/gemini.ts';
import {
  mcpConfigText,
  ROLES_FILE,
  type RoleConfig,
} from '../runtime/standalone/roles.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { Supervisor } from '../runtime/standalone/supervisor.ts';

/** The UTC day a test's turn ran on, for its list price. */
const DAY = '2026-12-25';

const ID = '01a2ae25-4626-75d3-af9a-914ab66843c7';
const noRole: RoleConfig = {
  mcpServers: {},
  allowedTools: [],
  disallowedTools: [],
  turnMinutes: 1,
};
const base = {
  unattended: false,
  providerSessionId: '',
  resume: false,
  mcpConfigPath: '/h/sessions/s/mcp.json',
  geminiServerPrefix: 'cm_fixture_',
  turnFolder: '/h/sessions/s/turns/1',
  role: noRole,
};

describe('the Codex adapter', () => {
  test.each([false, true])(
    'removes both user input tools on unattended turns (resume %s)',
    (resume) => {
      const input = {
        ...base,
        entry: { provider: 'codex' },
        resume,
        providerSessionId: ID,
      };
      const setting = 'tools.experimental_request_user_input.enabled=false';
      expect(codexTurnArgs({ ...input, unattended: true })).toContain(setting);
      expect(codexTurnArgs({ ...input, unattended: false })).not.toContain(
        setting,
      );
    },
  );

  test('maps each Paseo mode to Codex’s sandbox and approval settings, first turn and resume', () => {
    const entry = {
      provider: 'codex',
      model: 'gpt-6.2-sol',
      thinking: 'high',
      mode: 'auto-review',
    };
    expect(codexTurnArgs({ ...base, entry })).toEqual([
      'exec',
      '--json',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '-m',
      'gpt-6.2-sol',
      '-c',
      'model_reasoning_effort="high"',
      '-c',
      'sandbox_mode="workspace-write"',
      '-c',
      'approval_policy="on-request"',
      '-c',
      'approvals_reviewer="auto_review"',
      '-c',
      'mcp_servers={}',
      '-o',
      '/h/sessions/s/turns/1/last-message.txt',
      '-',
    ]);
    expect(
      codexTurnArgs({
        ...base,
        resume: true,
        providerSessionId: ID,
        entry: { provider: 'codex', mode: 'full-access' },
      }),
    ).toEqual([
      'exec',
      'resume',
      '--json',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'mcp_servers={}',
      '-o',
      '/h/sessions/s/turns/1/last-message.txt',
      ID,
      '-',
    ]);
    expect(
      codexTurnArgs({ ...base, entry: { provider: 'codex', mode: 'auto' } }),
    ).toContain('approval_policy="never"');
  });

  test('gives a role exactly its MCP servers as one -c table, and refuses what Codex cannot take', () => {
    const role: RoleConfig = {
      ...noRole,
      mcpServers: {
        docs: {
          type: 'http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer "x"' },
        },
        local: { command: '/bin/tool', args: ['--a', 'b c'], env: { K: 'v' } },
      },
    };
    const args = codexTurnArgs({ ...base, role, entry: { provider: 'codex' } });
    expect(args[args.indexOf('-o') - 1]).toBe(
      'mcp_servers={docs={url="https://example.com/mcp",http_headers={"Authorization"="Bearer \\"x\\""}},local={command="/bin/tool",args=["--a","b c"],env={"K"="v"}}}',
    );
    const refused = (over: Partial<RoleConfig>) =>
      codexAdapter.roleRefusal({ ...noRole, ...over });
    expect(
      refused({
        mcpServers: { old: { type: 'sse', url: 'https://example.com/sse' } },
      }),
    ).toMatch(/Codex takes stdio and http/);
    expect(
      refused({ mcpServers: { odd: { command: 'x', cwd: '/tmp' } } }),
    ).toMatch(/odd has a cwd/);
    expect(refused({ allowedTools: ['Bash(git *)'] })).toMatch(
      /Claude Code's tools/,
    );
    expect(refused({})).toBeNull();
  });

  test('refuses an entry Codex cannot run and a resume without a thread ID', () => {
    for (const [entry, why] of [
      [{ provider: 'claude' }, /does not run provider claude/],
      [{ provider: 'codex', mode: 'plan' }, /no mode "plan"/],
      [{ provider: 'codex', thinking: 'max' }, /no reasoning effort "max"/],
      [{ provider: 'codex', model: '-x' }, /invalid model/],
    ] as const)
      expect(() => codexTurnArgs({ ...base, entry })).toThrow(why);
    expect(() =>
      codexTurnArgs({ ...base, resume: true, entry: { provider: 'codex' } }),
    ).toThrow(/thread ID must be a UUID/);
  });

  test('reads the thread, the text, a failure and the turn’s tokens at list price', () => {
    // What codex-cli 0.171.0 wrote on 2026-12-25 for an account at its limit.
    const limited = [
      `{"type":"thread.started","thread_id":"${ID}"}`,
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"This session was recorded with model `gpt-6.2-sol` but is resuming with `gpt-6.3-astra`."}}',
      '{"type":"turn.started"}',
      '{"type":"error","message":"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 26th, 2026 2:27 PM."}',
      '{"type":"turn.failed","error":{"message":"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 26th, 2026 2:27 PM."}}',
    ].join('\n');
    expect(
      readCodexOutput(
        limited,
        { provider: 'codex', model: 'gpt-6.2-sol' },
        DAY,
      ),
    ).toEqual({
      sawInit: true,
      providerSessionId: ID,
      texts: [],
      result: {
        isError: true,
        subtype: 'turn.failed',
        errors: [
          'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 26th, 2026 2:27 PM.',
        ],
      },
    });
    const done = [
      `{"type":"thread.started","thread_id":"${ID}"}`,
      'not json',
      '{"type":"item.completed","item":{"id":"item_1","type":"reasoning","text":"thinking"}}',
      '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"PONG"}}',
      '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":100,"reasoning_output_tokens":50}}',
    ].join('\n');
    const reading = readCodexOutput(
      done,
      {
        provider: 'codex',
        model: 'gpt-6.2-sol',
      },
      DAY,
    );
    expect(reading).toMatchObject({
      texts: ['PONG'],
      result: { isError: false, text: 'PONG', errors: [] },
    });
    // 600 input at $2, 400 cache reads at $0.10, 100 output at $10 per million.
    expect(reading.turnCostUsd).toBeCloseTo(0.00224, 10);
    // 600 input at $8, 400 cache reads at $0.40, 100 output at $40 per million.
    expect(
      readCodexOutput(done, { provider: 'codex', model: 'gpt-6.2-astra' }, DAY)
        .turnCostUsd,
    ).toBeCloseTo(0.00896, 10);
    // A model with no list price here costs nothing known.
    expect(
      readCodexOutput(
        done,
        { provider: 'codex', model: 'codex-auto-review' },
        DAY,
      ).turnCostUsd,
    ).toBe(0);
  });

  test('feeds a chat each agent message once complete and each tool once, as it starts', () => {
    const read = codexFeedReader();
    const lines = [
      `{"type":"thread.started","thread_id":"${ID}"}`,
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"model changed"}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"reasoning","text":"thinking"}}',
      '{"type":"item.started","item":{"id":"item_2","type":"command_execution","command":"/bin/zsh -lc ls","aggregated_output":"","status":"in_progress"}}',
      '{"type":"item.completed","item":{"id":"item_2","type":"command_execution","command":"/bin/zsh -lc ls","aggregated_output":"a\\n","exit_code":0,"status":"completed"}}',
      '{"type":"item.completed","item":{"id":"item_3","type":"file_change","changes":[{"path":"/w/a.ts","kind":"update"},{"path":"/w/b.ts","kind":"add"}],"status":"completed"}}',
      '{"type":"item.started","item":{"id":"item_4","type":"mcp_tool_call","server":"docs","tool":"search","status":"in_progress"}}',
      '{"type":"item.started","item":{"id":"item_5","type":"agent_message","text":""}}',
      '{"type":"item.completed","item":{"id":"item_5","type":"agent_message","text":"Done."}}',
      'not json',
      '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}',
    ];
    expect(lines.flatMap(read)).toEqual([
      { kind: 'tool', name: 'command_execution', detail: '/bin/zsh -lc ls' },
      { kind: 'tool', name: 'file_change', detail: '/w/a.ts, /w/b.ts' },
      { kind: 'tool', name: 'docs.search' },
      { kind: 'text', text: 'Done.' },
    ]);
  });

  test('is available when codex login status says logged in', () => {
    const answer =
      (code: number, stderr: string): Runner =>
      () => ({ code, stdout: '', stderr });
    expect(
      codexAdapter.available(answer(0, 'Logged in using ChatGPT\n'), {}),
    ).toEqual({ available: true });
    expect(codexAdapter.available(answer(1, 'Not logged in\n'), {})).toEqual({
      available: false,
      reason: 'the codex CLI is not logged in',
    });
    expect(codexAdapter.available(answer(127, 'ENOENT'), {})).toEqual({
      available: false,
      reason: 'the codex CLI is not installed',
    });
  });
});

describe('the Antigravity adapter', () => {
  test('maps each Paseo mode to agy’s flags, first turn and resume, with the prompt as a stream-json message', () => {
    expect(
      antigravityTurnArgs({
        ...base,
        entry: {
          provider: 'antigravity',
          model: 'gemini-4-neon',
          thinking: 'high',
          mode: 'full-access',
        },
      }),
    ).toEqual([
      '--no-server',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-neon',
      '--effort',
      'high',
      '--dangerously-skip-permissions',
      '--log-file',
      '/h/sessions/s/turns/1/cli.log',
      '-p=',
    ]);
    const resumed = antigravityTurnArgs({
      ...base,
      resume: true,
      providerSessionId: ID,
      entry: { provider: 'antigravity', mode: 'plan' },
    });
    expect(resumed.slice(5, 9)).toEqual([
      '--mode',
      'plan',
      '--conversation',
      ID,
    ]);
    expect(
      antigravityTurnArgs({
        ...base,
        entry: { provider: 'antigravity', mode: 'default' },
      }),
    ).not.toContain('--mode');
    expect(JSON.parse(antigravityTurnInput('two\nlines'))).toEqual({
      event: 'user',
      message: { role: 'user', content: 'two\nlines' },
    });
  });

  test('refuses a role with its own MCP servers or tool lists, and entries it cannot run', () => {
    expect(
      antigravityAdapter.roleRefusal({
        ...noRole,
        mcpServers: { docs: { url: 'https://example.com/mcp' } },
      }),
    ).toMatch(/only from the operator’s own mcp_config.json/);
    expect(
      antigravityAdapter.roleRefusal({ ...noRole, disallowedTools: ['X'] }),
    ).toMatch(/Claude Code's tools/);
    expect(antigravityAdapter.roleRefusal(noRole)).toBeNull();
    for (const [entry, why] of [
      [{ provider: 'gemini' }, /does not run provider gemini/],
      [{ provider: 'antigravity', mode: 'auto-review' }, /no mode/],
      [{ provider: 'antigravity', thinking: 'huge' }, /no effort/],
    ] as const)
      expect(() => antigravityTurnArgs({ ...base, entry })).toThrow(why);
    expect(() =>
      antigravityTurnArgs({
        ...base,
        resume: true,
        entry: { provider: 'antigravity' },
      }),
    ).toThrow(/conversation ID must be a UUID/);
  });

  test('reads the conversation, the text and the turn’s tokens at list price, a stopped turn’s included', () => {
    // What agy 1.6.4 wrote on 2026-12-25 for a resumed turn and a stopped one.
    const conversation = 'e1b1dcb4-f62c-46f8-8c29-de238f2be6cf';
    const resumed = [
      `{"event":"init","conversation_id":"${conversation}","init":{"model":"gemini-4-neon","cwd":"/w","tools":["run_command"],"permission_mode":"request-review"}}`,
      `{"event":"step_update","step_update":{"conversation_id":"${conversation}","step_index":0,"state":"DONE","step_type":"user_input"}}`,
      `{"event":"step_update","step_update":{"conversation_id":"${conversation}","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"KUM"}}`,
      `{"event":"step_update","step_update":{"conversation_id":"${conversation}","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"QUAT\\n","duration_seconds":2.9,"usage":{"input_tokens":18711,"output_tokens":55,"thinking_tokens":48,"cache_read_tokens":14071,"total_tokens":18766}}}`,
      `{"event":"result","result":{"conversation_id":"${conversation}","status":"SUCCESS","response":"KUMQUAT\\n","duration_seconds":7.0,"num_turns":2,"usage":{"input_tokens":18711,"output_tokens":55,"thinking_tokens":48,"cache_read_tokens":14071,"total_tokens":18766}}}`,
    ].join('\n');
    const reading = readAntigravityOutput(
      resumed,
      {
        provider: 'antigravity',
        model: 'gemini-4-neon',
      },
      DAY,
    );
    expect(reading).toMatchObject({
      sawInit: true,
      providerSessionId: conversation,
      texts: ['KUMQUAT'],
      result: {
        isError: false,
        subtype: 'success',
        text: 'KUMQUAT',
        errors: [],
      },
    });
    // 4640 input at $3, 14071 cache reads at $0.15, 55 output at $15 per million.
    expect(reading.turnCostUsd).toBeCloseTo(
      (4640 * 3 + 14071 * 0.15 + 55 * 15) / 1e6,
      10,
    );
    const stopped = [
      `{"event":"init","conversation_id":"${conversation}","init":{}}`,
      `{"event":"step_update","step_update":{"step_index":7,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":16020,"output_tokens":140,"cache_read_tokens":0}}}`,
      `{"event":"step_update","step_update":{"step_index":8,"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}`,
      `{"event":"result","result":{"conversation_id":"${conversation}","status":"ERROR","response":"","error":"interrupted","usage":{"input_tokens":37052,"output_tokens":251,"thinking_tokens":168,"cache_read_tokens":28042}}}`,
    ].join('\n');
    expect(
      readAntigravityOutput(
        stopped,
        {
          provider: 'antigravity',
          model: 'gemini-4-neon',
        },
        DAY,
      ),
    ).toMatchObject({
      result: { isError: true, errors: ['interrupted'] },
      turnCostUsd: expect.closeTo(
        (9010 * 3 + 28042 * 0.15 + 251 * 15) / 1e6,
        10,
      ),
    });
    // A turn killed before its result still counts the steps it finished.
    expect(
      readAntigravityOutput(
        stopped.split('\n').slice(0, 3).join('\n'),
        {
          provider: 'antigravity',
          model: 'claude-opus-5-5',
        },
        DAY,
      ).turnCostUsd,
    ).toBeCloseTo((16020 * 4 + 140 * 20) / 1e6, 10);
    // An auth failure has no conversation.
    expect(
      readAntigravityOutput(
        '{"event":"result","result":{"conversation_id":"","status":"ERROR","error":"authentication failed or timed out"}}',
        { provider: 'antigravity' },
        DAY,
      ),
    ).toMatchObject({
      sawInit: false,
      result: { isError: true, errors: ['authentication failed or timed out'] },
    });
  });

  test('feeds a chat each response once its step is done and each tool step once', () => {
    const read = antigravityFeedReader();
    const step = (body: string) =>
      `{"event":"step_update","step_update":{"conversation_id":"c",${body}}}`;
    const lines = [
      '{"event":"init","conversation_id":"c","init":{}}',
      step('"step_index":0,"state":"DONE","step_type":"user_input"'),
      step(
        '"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Look"',
      ),
      step(
        '"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","command":"ls"',
      ),
      step(
        '"step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","command":"ls"',
      ),
      step(
        '"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"ing.\\n"',
      ),
      step('"step_index":3,"state":"DONE","step_type":"agent_response"'),
      '{"event":"result","result":{"conversation_id":"c","status":"SUCCESS","response":"Looking.\\n"}}',
    ];
    expect(lines.flatMap(read)).toEqual([
      { kind: 'tool', name: 'run_command', detail: 'ls' },
      { kind: 'text', text: 'Looking.' },
    ]);
  });

  test('is available when agy usage reads a quota, and says why not otherwise', () => {
    const home = testTempDir('standalone-agy-home-');
    const env = { HOME: home };
    const ran: string[][] = [];
    const answer =
      (code: number, stdout: string, stderr = ''): Runner =>
      (command, args) => {
        ran.push([command, ...args]);
        return { code, stdout, stderr };
      };
    // No sign-in token: agy is not run, since it would write its state folders.
    expect(antigravityAdapter.available(answer(0, ''), env)).toEqual({
      available: false,
      reason: 'the agy CLI is not signed in',
    });
    expect(ran).toEqual([]);
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'token',
      { mode: 0o600 },
    );
    expect(
      antigravityAdapter.available(
        answer(
          0,
          'Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-30T18:05:16Z\n',
        ),
        env,
      ),
    ).toEqual({ available: true });
    expect(
      antigravityAdapter.available(
        answer(
          0,
          '',
          'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n',
        ),
        env,
      ),
    ).toEqual({ available: false, reason: 'the agy CLI is not signed in' });
    expect(
      antigravityAdapter.available(answer(127, '', 'ENOENT'), env),
    ).toEqual({ available: false, reason: 'the agy CLI is not installed' });
  });

  test('runs no turn while the operator’s own MCP configuration names a server, or cannot be read', () => {
    const home = testTempDir('standalone-agy-servers-');
    const config = join(home, '.gemini', 'config');
    const global = join(config, 'mcp_config.json');
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'token',
      { mode: 0o600 },
    );
    const ran: string[][] = [];
    const quota: Runner = (command, args) => {
      ran.push([command, ...args]);
      return {
        code: 0,
        stdout: 'Gemini Models\tWeekly Limit Remaining\t79%\n',
        stderr: '',
      };
    };
    const env = { HOME: home };
    // No configuration, or one that names no server, loads nothing.
    expect(antigravityServersRefusal(home)).toBeNull();
    mkdirSync(join(config, 'plugins', 'empty'), { recursive: true });
    writeFileSync(join(config, 'plugins', '.DS_Store'), 'not a plugin');
    writeFileSync(global, '{}');
    expect(antigravityServersRefusal(home)).toBeNull();
    writeFileSync(global, '{"mcpServers":{}}');
    expect(antigravityServersRefusal(home)).toBeNull();
    expect(antigravityAdapter.hostRefusal(env)).toBeNull();
    expect(antigravityAdapter.available(quota, env)).toEqual({
      available: true,
    });

    // A global server: not available, so routing falls through, and agy is not run.
    writeFileSync(
      global,
      JSON.stringify({
        mcpServers: { operator: { command: 'operator-mcp' }, notes: {} },
      }),
    );
    const refusal = `Antigravity would load the operator's own MCP servers into every turn (${global}: operator, notes); the standalone runtime runs no Antigravity turn until they are removed (agy mcp remove <name>)`;
    expect(antigravityServersRefusal(home)).toBe(refusal);
    expect(antigravityAdapter.hostRefusal(env)).toBe(refusal);
    ran.length = 0;
    expect(antigravityAdapter.available(quota, env)).toEqual({
      available: false,
      reason: refusal,
    });
    expect(ran).toEqual([]);

    // A plugin's servers load as well.
    writeFileSync(global, '{"mcpServers":{}}');
    const plugin = join(config, 'plugins', 'tools', 'mcp_config.json');
    mkdirSync(join(config, 'plugins', 'tools'));
    writeFileSync(plugin, JSON.stringify({ mcpServers: { tooling: {} } }));
    expect(antigravityServersRefusal(home)).toContain(`${plugin}: tooling`);

    // A file it cannot read refuses too, since what a turn loads is unknown.
    writeFileSync(plugin, '{"mcpServers":');
    expect(antigravityServersRefusal(home)).toBe(
      `Antigravity's ${plugin} cannot be read (not valid JSON), so the MCP servers its turns would load are unknown`,
    );
    writeFileSync(plugin, '{"mcpServers":[]}');
    expect(antigravityServersRefusal(home)).toMatch(
      /mcpServers is not an object/,
    );

    // With no HOME it reads the account's own home, as agy does.
    writeFileSync(plugin, '{}');
    writeFileSync(global, JSON.stringify({ mcpServers: { operator: {} } }));
    const fallback = testTempDir('standalone-agy-account-');
    expect(antigravityServersRefusal(undefined, () => home)).toContain(
      `${global}: operator`,
    );
    expect(antigravityServersRefusal('', () => home)).toContain(
      `${global}: operator`,
    );
    expect(antigravityServersRefusal(undefined, () => fallback)).toBeNull();
  });

  test('installers need only the standalone provider CLIs on PATH, and at least one', () => {
    const folder = testTempDir('needed-commands-');
    const bin = join(folder, 'bin');
    mkdirSync(bin);
    expect(runtimeCommands('paseo')).toEqual(['paseo']);
    expect(runtimeCommands('standalone')).toEqual([
      'claude',
      'codex',
      'agy',
      'gemini',
    ]);
    expect(neededCommands('paseo', '')).toEqual(['paseo']);
    expect(() => neededCommands('standalone', bin)).toThrow(
      'no provider CLI the standalone runtime runs is on PATH (claude, codex, agy, gemini)',
    );
    // A file that is not executable does not count.
    writeFileSync(join(bin, 'claude'), '');
    writeFileSync(join(bin, 'agy'), '#!/bin/sh\n', { mode: 0o755 });
    expect(neededCommands('standalone', `/nowhere:${bin}`)).toEqual(['agy']);
  });

  test('knows its CLI versions by major.minor line', () => {
    expect(antigravityAdapter.version('1.6.4\n')).toBe('1.6.4');
    expect(codexAdapter.version('codex-cli 0.171.0\n')).toBe('0.171.0');
    expect(knownVersion(antigravityAdapter, '1.6.9')).toBe(true);
    expect(knownVersion(antigravityAdapter, '1.7.0')).toBe(false);
    expect(knownVersion(codexAdapter, '0.172.0')).toBe(false);
  });
});

// Stand-ins for `codex`, `agy` and `gemini`. Each records its calls (arguments, the
// standard input, folder, environment) in $FAKE_CALLS, keeps the sessions it
// has started in $FAKE_STATE, and acts on words in the prompt:
//   SLEEP  starts a tool in a process group of its own and waits (its pid in
//          $FAKE_STATE/tool); on SIGTERM it reaps the tool, and agy writes its
//          `interrupted` result with the turn's usage, as the real CLI does
//   SLOW   answers after 1.5 s
//   LIMIT  fails as an account at its usage limit
const COMMON = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const input = fs.readFileSync(0, 'utf8');
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const known = (id) => fs.existsSync(process.env.FAKE_STATE + '/' + id);
const keep = (id) => fs.writeFileSync(process.env.FAKE_STATE + '/' + id, '');
const record = (prompt) => fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ args, input, prompt, cwd: process.cwd(),
  env: { CREWMILL_SESSION_ID: process.env.CREWMILL_SESSION_ID, CLAUDECODE: process.env.CLAUDECODE, CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
    GEMINI_CLI_IN_SHELL: process.env.GEMINI_CLI_IN_SHELL } }) + '\\n');
const tool = (onStop) => {
  const child = spawn('sleep', ['300'], { stdio: 'ignore', detached: true });
  // The supervisor signals both groups. Node can dispatch the child's exit first.
  let stopping = false;
  let reaped = false;
  const finish = () => {
    onStop();
    process.exit(1);
  };
  child.once('exit', (code, signal) => {
    fs.writeFileSync(process.env.FAKE_STATE + '/tool-exit', child.pid + ' ' + (signal ?? code));
    if (signal !== 'SIGTERM') process.exit(2);
    reaped = true;
    if (stopping) finish();
    else setTimeout(() => process.exit(2), 300);
  });
  process.on('SIGTERM', () => {
    if (stopping) return;
    stopping = true;
    if (reaped) finish();
    else child.kill('SIGTERM');
  });
  const path = process.env.FAKE_STATE + '/tool';
  fs.writeFileSync(path + '.tmp', String(child.pid));
  fs.renameSync(path + '.tmp', path);
  setInterval(() => {}, 1000);
};
`;

const FAKE_CODEX = `#!/usr/bin/env node
${COMMON}
if (process.env.GEMINI_API_KEY) process.exit(49);
const resume = args[1] === 'resume';
const prompt = input;
record(prompt);
let id = resume ? args[args.length - 2] : randomUUID();
if (resume && !known(id)) {
  process.stderr.write('Error: thread/resume: thread/resume failed: no rollout found for thread id ' + id + ' (code -32600)\\n');
  process.exit(1);
}
keep(id);
out({ type: 'thread.started', thread_id: id });
out({ type: 'turn.started' });
const finish = () => {
  out({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'echo: ' + prompt } });
  out({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 50 } });
  process.exit(0);
};
if (prompt.includes('LIMIT')) {
  const message = 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 26th, 2026 2:27 PM.';
  out({ type: 'error', message });
  out({ type: 'turn.failed', error: { message } });
  process.exit(1);
} else if (prompt.includes('SLEEP')) tool(() => {});
else if (prompt.includes('SLOW')) setTimeout(finish, 1500);
else finish();
`;

const FAKE_AGY = `#!/usr/bin/env node
${COMMON}
const message = JSON.parse(input.trim().split('\\n')[0]);
const prompt = message.message.content;
record(prompt);
const resume = flag('--conversation');
const id = resume || randomUUID();
const usage = { input_tokens: 1000, output_tokens: 100, thinking_tokens: 60, cache_read_tokens: 400, total_tokens: 1100 };
const result = (status, extra) => out({ event: 'result', result: { conversation_id: id, status, response: '', num_turns: 1, usage, ...extra } });
if (resume && !known(id)) {
  process.stderr.write('error: conversation "' + id + '" not found\\n');
  result('ERROR', { error: 'conversation "' + id + '" not found', usage: { input_tokens: 0, output_tokens: 0 } });
  process.exit(1);
}
keep(id);
out({ event: 'init', conversation_id: id, init: { model: flag('--model'), cwd: process.cwd(), tools: [], permission_mode: args.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review' } });
out({ event: 'step_update', step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'user_input' } });
const finish = () => {
  out({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'echo: ' } });
  out({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: prompt, usage } });
  result('SUCCESS', { response: 'echo: ' + prompt });
  process.exit(0);
};
if (prompt.includes('SLEEP')) {
  out({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' } });
  tool(() => { process.stderr.write('error: interrupted\\n'); result('ERROR', { error: 'interrupted' }); });
} else if (prompt.includes('SLOW')) setTimeout(finish, 1500);
else finish();
`;

// The Gemini CLI takes the session ID it is given (`--session-id`) and
// refuses one it already has; `--resume` of one it never recorded fails
// before any output. Its assistant text comes in deltas, and a stopped turn
// still writes its `result` with the turn's stats.
const FAKE_GEMINI = `#!/usr/bin/env node
${COMMON}
const prompt = input;
record(prompt);
if(prompt.includes('SKIPSETTINGS')) process.stderr.write('Security Warning: Skipping user settings file');
const settings = process.env.GEMINI_CLI_HOME+'/.gemini/settings.json';
if ((fs.statSync(settings).mode & 0o777) !== 0o600 || (fs.statSync(process.env.GEMINI_CLI_HOME+'/.gemini').mode & 0o777) !== 0o700) process.exit(42);
fs.copyFileSync(settings,process.env.FAKE_STATE+'/role-copy.json');
fs.appendFileSync(process.env.FAKE_STATE + '/gemini-env.jsonl', JSON.stringify({
  trust: process.env.GEMINI_CLI_TRUST_WORKSPACE, settings: process.env.GEMINI_CLI_HOME + '/.gemini/settings.json' }) + '\\n');
if (process.env.GEMINI_API_KEY !== 'fixture-key' || !process.env.GEMINI_CLI_HOME.endsWith('/gemini-home')) process.exit(41);
for (const fd of [1,2]) {
  fs.writeSync(fd,process.env.GEMINI_API_KEY.slice(0,4));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
  fs.writeSync(fd,process.env.GEMINI_API_KEY.slice(4)+'\\n');
}
if(prompt.includes('INHERIT')) {
  const extra = spawn('sleep',['8'],{stdio:['ignore','inherit','inherit']});
  extra.unref();
}
const resume = flag('--resume');
const fixed = flag('--session-id');
if (resume && !known(resume)) {
  process.stderr.write('Error resuming session: Invalid session identifier "' + resume + '".\\n  Searched for sessions in /h/.gemini/tmp/w/chats.\\n');
  process.exit(42);
}
if (fixed && known(fixed)) {
  process.stderr.write('Error starting session: Session ID "' + fixed + '" already exists. Use --resume to resume it, or provide a different ID.\\n');
  process.exit(42);
}
const id = resume || fixed || randomUUID();
keep(id);
const at = () => new Date().toISOString();
const one = { total_tokens: 1160, input_tokens: 1000, output_tokens: 100, cached: 400, input: 600 };
const stats = { ...one, duration_ms: 5, tool_calls: 0, models: { [flag('--model') || 'gemini-3.1-pro-preview']: one } };
out({ type: 'init', timestamp: at(), session_id: id, model: flag('--model') || 'auto' });
out({ type: 'message', timestamp: at(), role: 'user', content: prompt });
const finish = () => {
  out({ type: 'message', timestamp: at(), role: 'assistant', content: 'echo: ', delta: true });
  out({ type: 'message', timestamp: at(), role: 'assistant', content: prompt, delta: true });
  out({ type: 'result', timestamp: at(), status: 'success', stats });
  process.exit(0);
};
if (prompt.includes('LIMIT')) {
  const message = 'You have exhausted your capacity on this model. Your quota will reset after 2h4m.';
  out({ type: 'error', timestamp: at(), severity: 'error', message });
  out({ type: 'result', timestamp: at(), status: 'error', error: { type: 'Error', message }, stats });
  process.exit(1);
} else if (prompt.includes('SLEEP')) {
  out({ type: 'message', timestamp: at(), role: 'assistant', content: 'Running it.', delta: true });
  out({ type: 'tool_use', timestamp: at(), tool_name: 'run_shell_command', tool_id: 't1', parameters: { command: 'sleep 300' } });
  tool(() => out({ type: 'result', timestamp: at(), status: 'error', error: { type: 'FatalCancellationError', message: 'Operation cancelled.' }, stats }));
} else if (prompt.includes('SLOW')) setTimeout(finish, 1500);
else finish();
`;

interface Call {
  args: string[];
  input: string;
  prompt: string;
  cwd: string;
  env: Record<string, string | undefined>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function expectToolStopped(stateDir: string, tool: number) {
  try {
    expect(alive(tool)).toBe(false);
  } catch (error) {
    const state = spawnSync(
      'ps',
      ['-o', 'pid,ppid,pgid,stat,comm', '-p', String(tool)],
      {
        encoding: 'utf8',
      },
    );
    console.error(
      `Tool ${tool} still visible after interrupt`,
      state.stdout,
      state.stderr,
      state.error,
    );
    throw error;
  }
  expect(readFileSync(join(stateDir, 'tool-exit'), 'utf8')).toBe(
    `${tool} SIGTERM`,
  );
}

async function until(
  supervisor: Supervisor,
  done: () => boolean,
  ms = 20_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    supervisor.tick();
    if (done()) return;
    if (Date.now() > deadline)
      throw new Error('timed out waiting for the supervisor');
    await sleep(50);
  }
}

function setup(roles?: unknown) {
  const root = realpathSync(testTempDir('standalone-adapters-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  const work = join(root, 'work');
  for (const folder of [home, bin, state, work]) mkdirSync(folder);
  writeFileSync(join(root, '.crewmill-gemini-key'), 'fixture-key', {
    mode: 0o600,
  });
  const calls = join(root, 'calls.jsonl');
  writeFileSync(calls, '');
  standIn(join(bin, 'codex'), FAKE_CODEX);
  standIn(join(bin, 'agy'), FAKE_AGY);
  standIn(join(bin, 'gemini'), FAKE_GEMINI);
  if (roles !== undefined)
    writeFileSync(join(home, ROLES_FILE), JSON.stringify(roles));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
    GEMINI_API_KEY: 'ambient',
    FAKE_CALLS: calls,
    FAKE_STATE: state,
    // A supervisor started from inside another agent's shell passes neither on.
    CLAUDECODE: '1',
    CODEX_THREAD_ID: 'parent-thread',
    // Nor that it runs inside a Gemini CLI's shell, or its trust choice.
    GEMINI_CLI_IN_SHELL: '1',
    GEMINI_CLI_TRUST_WORKSPACE: 'false',
    // No system settings of the operator's, whatever this Mac has.
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, 'no-system-settings.json'),
  };
  const lines: string[] = [];
  const supervisor = (now?: () => Date) =>
    new Supervisor({
      home,
      env,
      command: (adapter) => join(bin, adapter.command),
      stopGraceMs: 300,
      say: (line) => lines.push(line),
      ...(now ? { now } : {}),
    });
  const runtime = (run: Runner = realRunner): AgentRuntime =>
    createStandaloneRuntime({ home, run, env });
  const readCalls = (): Call[] =>
    readFileSync(calls, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Call);
  const store = createSessionStore({ home, env });
  return {
    root,
    env,
    home,
    work,
    state,
    supervisor,
    runtime,
    readCalls,
    store,
    lines,
  };
}

const CLIS = [
  {
    name: 'Codex',
    entry: {
      provider: 'codex',
      model: 'gpt-6.2-sol',
      thinking: 'high',
      mode: 'auto-review',
    },
    // 600 input at $2, 400 cache reads at $0.10, 100 output at $10 per million.
    turnCost: 0.00224,
    resumeArgs: (id: string) => ['exec', 'resume', id],
    resumed: (args: string[]) => [args[0], args[1], args.at(-2)],
    // Codex writes no usage for a stopped turn.
    stoppedCost: 0,
  },
  {
    name: 'Antigravity',
    entry: {
      provider: 'antigravity',
      model: 'gemini-4-neon',
      thinking: 'high',
      mode: 'full-access',
    },
    // 600 input at $3, 400 cache reads at $0.15, 100 output at $15 per million.
    turnCost: 0.00336,
    resumeArgs: (id: string) => ['--conversation', id],
    resumed: (args: string[]) =>
      args.slice(
        args.indexOf('--conversation'),
        args.indexOf('--conversation') + 2,
      ),
    // Its interrupted result carries the turn's usage.
    stoppedCost: 0.00336,
  },
] as const;

describe.each(CLIS)('the supervisor with $name', (cli) => {
  test('prices a turn’s tokens on the UTC day it ended, across a price change', async () => {
    const t = setup();
    let clock = new Date('2026-12-31T23:00:00Z');
    const supervisor = t.supervisor(() => clock);
    const id = t.runtime().start({
      role: 'builder',
      entry: { ...cli.entry, model: 'gemini-3.8-flash' },
      workspace: t.work,
      prompt: 'first task',
    }).id!;
    await until(supervisor, () => t.store.read(id).status === 'idle');
    // 600 input, 400 cache reads and 100 output at $0.75, $0.075 and $3.75
    // per million through 2026-12-31, and twice that from 2027-01-01.
    const before = (600 * 0.75 + 400 * 0.075 + 100 * 3.75) / 1e6;
    expect(t.store.read(id).costUsd).toBeCloseTo(before, 10);
    // A turn that starts before midnight and ends after it is on the new card.
    clock = new Date('2026-12-31T23:59:59Z');
    t.runtime().send(id, 'second task');
    supervisor.tick();
    expect(t.store.read(id).turn?.n).toBe(2);
    clock = new Date('2027-01-01T00:00:01Z');
    await until(
      supervisor,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    const record = t.store.read(id);
    expect(record.lastTurn).toMatchObject({
      n: 2,
      outcome: 'completed',
      endedAt: '2027-01-01T00:00:01.000Z',
    });
    expect(record.lastTurn?.costUsd).toBeCloseTo(2 * before, 10);
    expect(record.costUsd).toBeCloseTo(3 * before, 10);
  });

  test('starts a session with no provider ID, learns it from the first turn and resumes it', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: cli.entry,
      workspace: t.work,
      prompt: 'first task',
      title: 'Builder one',
    }).id!;
    expect(t.store.read(id).provider).toEqual({
      sessionId: '',
      started: false,
    });
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'idle');
    const first = t.readCalls()[0]!;
    expect(first.prompt).toBe('first task');
    expect(first.cwd).toBe(t.work);
    expect(first.env).toEqual({ CREWMILL_SESSION_ID: id });
    expect(first.args).not.toContain('resume');
    expect(first.args).not.toContain('--conversation');
    const record = t.store.read(id);
    expect(record.provider.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(record).toMatchObject({
      provider: { started: true },
      lastTurn: { n: 1, outcome: 'completed' },
    });
    expect(record.costUsd).toBeCloseTo(cli.turnCost, 10);
    expect(record.providerCostUsd).toBeUndefined();

    t.runtime().send(id, 'second task');
    await until(
      supervisor,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    const second = t.readCalls()[1]!;
    expect(cli.resumed(second.args)).toEqual(
      cli.resumeArgs(record.provider.sessionId),
    );
    expect(second.prompt).toBe('second task');
    expect(t.store.read(id).provider.sessionId).toBe(record.provider.sessionId);
    expect(t.runtime().inspect(id).cost).toBeCloseTo(2 * cli.turnCost, 10);
    expect(t.runtime().logs(id, 10).messages).toEqual([
      expect.objectContaining({ type: 'user_message', text: 'first task' }),
      expect.objectContaining({
        type: 'assistant_message',
        text: 'echo: first task',
      }),
      expect.objectContaining({ type: 'user_message', text: 'second task' }),
      expect.objectContaining({
        type: 'assistant_message',
        text: 'echo: second task',
      }),
    ]);
    expect(t.lines).toEqual([]);
  });

  test('interrupt stops the turn and its tool in a group of its own, and the next turn resumes the session', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry: cli.entry,
      workspace: t.work,
      prompt: 'SLEEP on it',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => existsSync(join(t.state, 'tool')));
    const turn = t.store.read(id).turn!;
    const tool = Number(readFileSync(join(t.state, 'tool'), 'utf8'));
    expect(alive(turn.pid) && alive(tool)).toBe(true);
    runtime.send(id, 'stop and look at this', 'interrupt');
    await until(
      supervisor,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    expect(alive(turn.pid)).toBe(false);
    expectToolStopped(t.state, tool);
    const record = t.store.read(id);
    expect(record).toMatchObject({
      status: 'idle',
      provider: { started: true },
      lastTurn: { n: 2, outcome: 'completed' },
    });
    const second = t.readCalls()[1]!;
    expect(second.prompt).toBe('stop and look at this');
    expect(cli.resumed(second.args)).toEqual(
      cli.resumeArgs(record.provider.sessionId),
    );
    expect(readFileSync(t.store.logPath(id), 'utf8')).toMatch(
      new RegExp(
        `turn 1 interrupted, \\$${cli.stoppedCost.toFixed(4).replace('.', '\\.')}`,
      ),
    );
    expect(record.costUsd).toBeCloseTo(cli.stoppedCost + cli.turnCost, 10);
  });

  test('a session the CLI says it has no record of is failed with its ID forgotten, and resume starts a new one', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: cli.entry,
      workspace: t.work,
      prompt: 'first task',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'idle');
    const gone = t.store.read(id).provider.sessionId;
    // The CLI loses the session (its thread was named but never written).
    rmSync(join(t.state, gone));
    t.runtime().send(id, 'second task');
    await until(supervisor, () => t.store.read(id).status === 'failed');
    expect(cli.resumed(t.readCalls()[1]!.args)).toEqual(cli.resumeArgs(gone));
    const reason = `has no record of its session ${gone}, so the session starts a new one at its next turn`;
    expect(t.store.read(id)).toMatchObject({
      provider: { sessionId: '', started: false },
      reason: expect.stringContaining(reason),
      // Held, so no turn runs on a new session before a resume asks for it.
      held: expect.stringContaining(reason),
    });
    supervisor.tick();
    expect(t.readCalls()).toHaveLength(2);
    expect(t.store.inbox(id).map(({ message }) => message.text)).toEqual([
      'second task',
    ]);
    t.runtime().resume(id, 'carry on');
    await until(
      supervisor,
      () => t.store.read(id).status === 'idle' && !t.store.read(id).turn,
    );
    const last = t.readCalls().at(-1)!;
    expect(last.args).not.toContain('resume');
    expect(last.args).not.toContain('--conversation');
    expect(last.prompt).toContain('second task');
    expect(last.prompt).toContain('carry on');
    const fresh = t.store.read(id).provider;
    expect(fresh.started).toBe(true);
    expect(fresh.sessionId).not.toBe(gone);
  });

  test('a first turn running while the supervisor restarts is found by its command line and ended by the next one', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: cli.entry,
      workspace: t.work,
      prompt: 'SLOW work',
    }).id!;
    const first = t.supervisor();
    await until(first, () => !!t.store.read(id).turn);
    // No provider ID yet: the turn is known by the session folder on its command line.
    expect(t.store.read(id).provider.sessionId).toBe('');
    const pid = t.store.read(id).turn!.pid;
    const second = t.supervisor();
    expect(alive(pid)).toBe(true);
    await until(second, () => t.store.read(id).status === 'idle');
    expect(t.store.read(id)).toMatchObject({
      provider: { started: true },
      lastTurn: { outcome: 'completed' },
    });
    expect(t.store.read(id).provider.sessionId).not.toBe('');
  });
});

describe('the supervisor with a role these CLIs cannot serve', () => {
  test.each(['builder', 'g5', 'lead', 'onboarding'])(
    'Codex question tools on the first and resumed turn for %s',
    async (role) => {
      const t = setup();
      const runtime = t.runtime();
      const id = runtime.start({
        role,
        interactive: role === 'lead',
        entry: CLIS[0].entry,
        workspace: t.work,
        prompt: 'first task',
      }).id!;
      const supervisor = t.supervisor();
      await until(supervisor, () => t.store.read(id).status === 'idle');
      runtime.send(id, 'second task');
      await until(
        supervisor,
        () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
      );
      expect(t.readCalls()).toHaveLength(2);
      for (const turn of t.readCalls())
        expect(
          turn.args.includes(
            'tools.experimental_request_user_input.enabled=false',
          ),
        ).toBe(role === 'builder' || role === 'g5');
    },
  );

  test('Codex gets the role’s MCP servers; Antigravity is refused them at start and held at a turn', async () => {
    const servers = { docs: { type: 'http', url: 'https://example.com/mcp' } };
    const t = setup({
      version: 1,
      roles: { builder: { mcpServers: servers } },
    });
    const codex = t.runtime().start({
      role: 'builder',
      entry: CLIS[0].entry,
      workspace: t.work,
      prompt: 'task',
    }).id!;
    expect(() =>
      t.runtime().start({
        role: 'builder',
        entry: CLIS[1].entry,
        workspace: t.work,
        prompt: 'task',
      }),
    ).toThrow(/role builder: Antigravity takes MCP servers only/);
    // A session started before the roles file named servers is held at its turn.
    writeFileSync(join(t.home, ROLES_FILE), JSON.stringify({ version: 1 }));
    const antigravity = t.runtime().start({
      role: 'builder',
      entry: CLIS[1].entry,
      workspace: t.work,
      prompt: 'task',
    }).id!;
    writeFileSync(
      join(t.home, ROLES_FILE),
      JSON.stringify({
        version: 1,
        roles: { builder: { mcpServers: servers } },
      }),
    );
    const supervisor = t.supervisor();
    await until(
      supervisor,
      () =>
        t.store.read(codex).status === 'idle' &&
        !!t.store.read(antigravity).held,
    );
    expect(t.readCalls()).toHaveLength(1);
    expect(t.readCalls()[0]!.args).toContain(
      'mcp_servers={docs={url="https://example.com/mcp"}}',
    );
    expect(t.store.read(antigravity)).toMatchObject({
      status: 'failed',
      held: expect.stringMatching(
        /role builder: Antigravity takes MCP servers/,
      ),
    });
    // Its first prompt stays in the inbox for a resume once the role is fixed.
    expect(t.store.inbox(antigravity)).toHaveLength(1);
  });

  test('Antigravity is refused at start and held at a turn while the operator’s own MCP configuration names a server', async () => {
    const t = setup();
    const config = join(t.root, '.gemini', 'config');
    mkdirSync(config, { recursive: true });
    const served = () =>
      writeFileSync(
        join(config, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { operator: { command: 'op' } } }),
      );
    served();
    const start = () =>
      t.runtime().start({
        role: 'builder',
        entry: CLIS[1].entry,
        workspace: t.work,
        prompt: 'task',
      }).id!;
    expect(start).toThrow(/would load the operator's own MCP servers/);
    // A session started before the server was added is held at its turn.
    writeFileSync(join(config, 'mcp_config.json'), '{}');
    const id = start();
    served();
    const supervisor = t.supervisor();
    await until(supervisor, () => !!t.store.read(id).held);
    expect(t.store.read(id)).toMatchObject({
      status: 'failed',
      held: expect.stringMatching(
        /would load the operator's own MCP servers into every turn \(.*mcp_config\.json: operator\)/,
      ),
    });
    expect(t.readCalls()).toEqual([]);
    expect(t.store.inbox(id)).toHaveLength(1);
    // With the server removed, a resume runs the held prompt with the new one.
    writeFileSync(join(config, 'mcp_config.json'), '{}');
    t.runtime().resume(id, 'carry on');
    await until(supervisor, () => t.store.read(id).status === 'idle');
    expect(t.readCalls().map((call) => call.prompt)).toEqual([
      'task\n\n---\n\ncarry on',
    ]);
  });

  test('a session’s own HOME decides which Antigravity configuration is checked, at start and at its turns', async () => {
    const t = setup();
    const served = (home: string) => {
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
      writeFileSync(
        join(home, '.gemini', 'config', 'mcp_config.json'),
        JSON.stringify({ mcpServers: { operator: { command: 'op' } } }),
      );
    };
    const own = join(t.root, 'own-home');
    mkdirSync(own);
    const start = (env?: Record<string, string>) =>
      t.runtime().start({
        role: 'builder',
        entry: CLIS[1].entry,
        workspace: t.work,
        prompt: 'task',
        ...(env ? { env } : {}),
      }).id!;
    // The session's HOME names servers; the runtime's does not.
    served(own);
    expect(() => start({ HOME: own })).toThrow(
      /would load the operator's own MCP servers/,
    );
    // The runtime's HOME names servers; the session's own does not.
    rmSync(join(own, '.gemini'), { recursive: true });
    served(t.root);
    const id = start({ HOME: own });
    expect(start).toThrow(/would load the operator's own MCP servers/);
    // At a turn, the session's HOME is checked too.
    served(own);
    const supervisor = t.supervisor();
    await until(supervisor, () => !!t.store.read(id).held);
    expect(t.store.read(id).held).toContain(
      join(own, '.gemini', 'config', 'mcp_config.json'),
    );
    expect(t.readCalls()).toEqual([]);
  });

  test('a lost first turn whose resume the CLI has no record of keeps its once-redelivered messages for the new session', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: CLIS[0].entry,
      workspace: t.work,
      prompt: 'SLEEP on it',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => existsSync(join(t.state, 'tool')));
    // The Mac stops in the turn's first moments: its CLI and tool are gone,
    // and so is the thread it named, which Codex never wrote.
    const turn = t.store.read(id).turn!;
    const tool = Number(readFileSync(join(t.state, 'tool'), 'utf8'));
    const kill = (pid: number) => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    };
    const started = [turn.pid];
    try {
      kill(-turn.pid);
      kill(tool);
      // No tick until the thread is gone too: a tick that saw the CLI gone
      // would start the resume at once, and it would find the thread.
      for (const name of readdirSync(t.state))
        if (name !== 'tool') rmSync(join(t.state, name));
      // The lost turn handed its message back once; the resume of the thread
      // its output named is lost too, and the session is held with it kept.
      await until(supervisor, () => {
        const pid = t.store.read(id).turn?.pid;
        if (pid && !started.includes(pid)) started.push(pid);
        return !!t.store.read(id).held;
      });
      const calls = t.readCalls();
      expect(calls).toHaveLength(2);
      expect(calls[1]!.args.slice(0, 2)).toEqual(['exec', 'resume']);
      expect(t.store.read(id)).toMatchObject({
        provider: { sessionId: '', started: false },
        held: expect.stringMatching(/has no record of its session/),
      });
      expect(t.store.inbox(id).map(({ message }) => message.text)).toEqual([
        'SLEEP on it',
      ]);
    } finally {
      // Ours to end if an assertion failed with a turn still running.
      for (const pid of started) kill(-pid);
      kill(Number(readFileSync(join(t.state, 'tool'), 'utf8')));
    }
  });

  test('a turn whose pid now runs another program is ended from its output, and nothing is signalled', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: CLIS[0].entry,
      workspace: t.work,
      prompt: 'SLEEP on it',
    }).id!;
    await until(t.supervisor(), () => existsSync(join(t.state, 'tool')));
    const turn = t.store.read(id).turn!;
    const tool = Number(readFileSync(join(t.state, 'tool'), 'utf8'));
    expect(t.store.read(id).provider.sessionId).toBe('');
    let next: number | undefined;
    try {
      // A later supervisor finds the pid alive but its command line no longer
      // names the session folder, as when the pid was reused.
      const looked: number[] = [];
      new Supervisor({
        home: t.home,
        env: t.env,
        command: (adapter) => join(t.root, 'bin', adapter.command),
        processCommand: (pid) => {
          looked.push(pid);
          return '/usr/bin/some-other-program --serve';
        },
        say: () => {},
      }).tick();
      expect(looked).toContain(turn.pid);
      const record = t.store.read(id);
      next = record.turn?.pid;
      expect(record.lastTurn?.n).toBe(1);
      // The thread its output named is kept, and the lost turn's prompt
      // runs again as a resume of it.
      expect(record.provider).toMatchObject({ started: true });
      expect(record.provider.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(record.turn?.n).toBe(2);
      // The program at that pid, and the one below it, got no signal.
      await sleep(400);
      expect(alive(turn.pid)).toBe(true);
      expect(alive(tool)).toBe(true);
      expect(t.readCalls()[1]!.args.slice(0, 2)).toEqual(['exec', 'resume']);
      expect(t.readCalls()[1]!.args.at(-2)).toBe(record.provider.sessionId);
    } finally {
      // Ours to end: the first turn and its tool, then the second turn's
      // group and any tool it started before it ended.
      const kill = (pid: number) => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Gone already.
        }
      };
      kill(tool);
      kill(-turn.pid);
      if (next) kill(-next);
      kill(Number(readFileSync(join(t.state, 'tool'), 'utf8')));
    }
  });

  test('a turn at Codex’s usage limit fails the session with the CLI’s message and keeps the thread for a resume', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: CLIS[0].entry,
      workspace: t.work,
      prompt: 'LIMIT reached',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'failed');
    const record = t.store.read(id);
    expect(record.reason).toMatch(/You’ve hit your usage limit/);
    expect(record.provider.started).toBe(true);
    expect(t.runtime().list()).toMatchObject([{ id, status: 'error' }]);
    t.runtime().resume(id, 'limit reset, carry on');
    await until(supervisor, () => t.store.read(id).status === 'idle');
    expect(t.readCalls()[1]!.args.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(t.readCalls()[1]!.args.at(-2)).toBe(record.provider.sessionId);
  });

  test('an adapter whose turn names no file in the session folder is held, since its CLI could not be told from another process', () => {
    const t = setup();
    const blind = {
      ...codexAdapter,
      turnArgs: (input: Parameters<typeof codexAdapter.turnArgs>[0]) =>
        codexTurnArgs(input).filter(
          (arg) => arg !== '-o' && !arg.endsWith('last-message.txt'),
        ),
    };
    const id = t.runtime().start({
      role: 'builder',
      entry: CLIS[0].entry,
      workspace: t.work,
      prompt: 'task',
    }).id!;
    // The stand-in, so a guard that let the turn start would not run the real CLI.
    new Supervisor({
      home: t.home,
      adapters: { codex: blind },
      command: (adapter) => join(t.root, 'bin', adapter.command),
      say: () => {},
    }).tick();
    expect(t.store.read(id)).toMatchObject({
      status: 'failed',
      held: expect.stringMatching(/names no file in the session folder/),
    });
    expect(t.readCalls()).toEqual([]);
    expect(t.store.inbox(id)).toHaveLength(1);
  });

  test('a role with Claude Code tool lists cannot start on Codex or Antigravity', () => {
    const t = setup({
      version: 1,
      roles: { default: { allowedTools: ['Bash(git *)'] } },
    });
    for (const cli of CLIS)
      expect(() =>
        t.runtime().start({
          role: 'lead',
          entry: cli.entry,
          workspace: t.work,
          prompt: 'task',
        }),
      ).toThrow(RuntimeError);
    // Claude Code takes them.
    expect(
      t.runtime().start({
        role: 'lead',
        entry: { provider: 'claude' },
        workspace: t.work,
        prompt: 'task',
      }).id,
    ).toBeTruthy();
  });
});

describe('the Gemini CLI adapter', () => {
  const entry = {
    provider: 'gemini',
    model: 'gemini-3.1-pro-preview',
    thinking: 'high',
    mode: 'yolo',
  };

  test('fixes the session on the first turn and resumes it, with each approval mode, no extension and only the role’s servers', () => {
    expect(geminiTurnArgs({ ...base, providerSessionId: ID, entry })).toEqual([
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--extensions',
      'none',
      // No server: a private, undefined name keeps the allow-list closed.
      '--allowed-mcp-server-names',
      'cm_fixture_',
      '--model',
      'gemini-3.1-pro-preview',
      '--approval-mode',
      'yolo',
      '--session-id',
      ID,
      '--policy',
      '/h/sessions/s/turns/1',
    ]);
    const resumed = geminiTurnArgs({
      ...base,
      providerSessionId: ID,
      resume: true,
      entry: { provider: 'gemini', mode: 'autoEdit' },
      role: {
        ...noRole,
        mcpServers: {
          docs: { type: 'http', url: 'https://example.com/mcp' },
          files: { command: 'files-mcp', args: ['--root', '/w'], env: {} },
        },
      },
    });
    expect(resumed).toEqual([
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--extensions',
      'none',
      '--allowed-mcp-server-names',
      'docs,files',
      '--approval-mode',
      'auto_edit',
      '--resume',
      ID,
      '--policy',
      '/h/sessions/s/turns/1',
    ]);
    for (const [mode, value] of [
      ['default', 'default'],
      ['plan', 'plan'],
    ])
      expect(
        geminiTurnArgs({
          ...base,
          providerSessionId: ID,
          entry: { provider: 'gemini', mode },
        }),
      ).toContain(value);
    // A session whose ID was forgotten starts a new one the CLI names.
    const fresh = geminiTurnArgs({ ...base, entry: { provider: 'gemini' } });
    expect(fresh).not.toContain('--session-id');
    expect(fresh).not.toContain('--resume');
    // The CLI reads the role file from its private home.
    expect(
      geminiAdapter.turnVariables!({ ...base, providerSessionId: ID, entry }),
    ).toEqual({ GEMINI_CLI_HOME: '/h/sessions/s/gemini-home' });
  });

  test('refuses entries, roles and session IDs it cannot run', () => {
    for (const [one, why] of [
      [{ provider: 'gemini', mode: 'full-access' }, /no approval mode/],
      [{ provider: 'gemini', thinking: 'low' }, /takes no effort per turn/],
      [{ provider: 'gemini', model: '-p' }, /invalid model/],
      [{ provider: 'antigravity' }, /does not run provider antigravity/],
    ] as const)
      expect(geminiAdapter.entryRefusal(one)).toMatch(why);
    expect(geminiAdapter.entryRefusal({ provider: 'gemini' })).toBeNull();
    expect(
      geminiAdapter.roleRefusal({ ...noRole, allowedTools: ['Bash(git *)'] }),
    ).toMatch(/takes no allowedTools/);
    for (const [servers, why] of [
      [{ mcp: { command: 'x' } }, /mcp\.serverCommand/],
      [
        { docs: { type: 'ws', url: 'wss://example.com' } },
        /stdio, http and sse/,
      ],
      [
        { docs: { command: 'x', timeout: 5 } },
        /cannot take MCP server docs’s timeout/,
      ],
      [
        { docs: { command: 'x', args: [1] } },
        /cannot take MCP server docs’s args/,
      ],
      [
        { docs: { url: 'https://example.com', headers: { a: 1 } } },
        /docs’s headers/,
      ],
    ] as const)
      expect(
        geminiAdapter.roleRefusal({ ...noRole, mcpServers: servers }),
      ).toMatch(why);
    expect(
      geminiAdapter.roleRefusal({
        ...noRole,
        mcpServers: {
          docs: { type: 'sse', url: 'https://example.com/sse', headers: {} },
          files: { type: 'stdio', command: 'files', args: [], env: { A: 'b' } },
        },
      }),
    ).toBeNull();
    expect(() =>
      geminiTurnArgs({ ...base, providerSessionId: 'latest', entry }),
    ).toThrow(RuntimeError);
    expect(() => geminiTurnArgs({ ...base, resume: true, entry })).toThrow(
      /must be a UUID/,
    );
  });

  test('reads the session, the text around tools, a failure and the turn’s tokens at list price', () => {
    const lines = [
      { type: 'init', session_id: ID, model: 'auto' },
      { type: 'message', role: 'user', content: 'do it' },
      { type: 'message', role: 'assistant', content: 'Looking', delta: true },
      { type: 'message', role: 'assistant', content: ' first.', delta: true },
      {
        type: 'tool_use',
        tool_name: 'run_shell_command',
        tool_id: 't1',
        parameters: { command: 'ls' },
      },
      { type: 'tool_result', tool_id: 't1', status: 'success', output: 'a' },
      { type: 'message', role: 'assistant', content: 'Done.', delta: true },
      {
        type: 'result',
        status: 'success',
        stats: {
          total_tokens: 2660,
          input_tokens: 2000,
          output_tokens: 300,
          cached: 500,
          input: 1500,
          models: {
            // 600 input at $2, 400 cache reads at $0.20, 160 output (100
            // and 60 of thinking) at $12 per million.
            'gemini-3.1-pro-preview': {
              total_tokens: 1160,
              input_tokens: 1000,
              output_tokens: 100,
              cached: 400,
              input: 600,
            },
            // A model the price list does not name is priced at nothing.
            'gemini-unlisted': {
              total_tokens: 1500,
              input_tokens: 1000,
              output_tokens: 200,
              cached: 100,
              input: 900,
            },
          },
        },
      },
    ];
    const reading = readGeminiOutput(
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\nnot json\n`,
      DAY,
    );
    expect(reading).toMatchObject({
      sawInit: true,
      providerSessionId: ID,
      texts: ['Looking first.', 'Done.'],
      result: { isError: false, subtype: 'success', text: 'Done.', errors: [] },
    });
    expect(reading.turnCostUsd).toBeCloseTo(0.0032, 10);

    const failed = readGeminiOutput(
      [
        { type: 'init', session_id: ID, model: 'auto' },
        { type: 'error', severity: 'warning', message: 'retrying' },
        { type: 'error', severity: 'error', message: 'quota exhausted' },
        {
          type: 'result',
          status: 'error',
          error: { type: 'Error', message: 'request failed' },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n'),
      DAY,
    );
    expect(failed.result).toEqual({
      isError: true,
      subtype: 'error',
      errors: ['quota exhausted', 'request failed'],
    });
    expect(failed.turnCostUsd).toBeUndefined();
    // A turn the CLI ended before its result: its text still counts.
    expect(
      readGeminiOutput(
        JSON.stringify({ type: 'message', role: 'assistant', content: 'half' }),
        DAY,
      ),
    ).toEqual({ sawInit: false, texts: ['half'] });
  });

  test('feeds a chat the assistant’s text once a tool or the result ends it, and each tool as it starts', () => {
    const read = geminiFeedReader();
    const feed = (event: unknown) => read(JSON.stringify(event));
    expect(feed({ type: 'init', session_id: ID })).toEqual([]);
    expect(
      feed({
        type: 'message',
        role: 'assistant',
        content: 'Reading',
        delta: true,
      }),
    ).toEqual([]);
    expect(
      feed({
        type: 'tool_use',
        tool_name: 'read_file',
        tool_id: 't1',
        parameters: { file_path: 'a.ts' },
      }),
    ).toEqual([
      { kind: 'text', text: 'Reading' },
      { kind: 'tool', name: 'read_file', detail: 'a.ts' },
    ]);
    expect(feed({ type: 'message', role: 'user', content: 'x' })).toEqual([]);
    feed({ type: 'message', role: 'assistant', content: 'All ', delta: true });
    feed({ type: 'message', role: 'assistant', content: 'done.', delta: true });
    expect(feed({ type: 'result', status: 'success' })).toEqual([
      { kind: 'text', text: 'All done.' },
    ]);
    expect(read('not json')).toEqual([]);
  });

  test('runs no turn while the operator has system settings or system defaults a turn would leave out', () => {
    const root = testTempDir('gemini-system-');
    const settings = join(root, 'settings.json');
    const env = { GEMINI_CLI_SYSTEM_SETTINGS_PATH: settings };
    expect(geminiSystemFiles(env)).toEqual([
      settings,
      join(root, 'system-defaults.json'),
    ]);
    expect(geminiSystemFiles({}, 'darwin')).toEqual([
      '/Library/Application Support/GeminiCli/settings.json',
      '/Library/Application Support/GeminiCli/system-defaults.json',
    ]);
    expect(geminiSystemFiles({}, 'linux')[0]).toBe(
      '/etc/gemini-cli/settings.json',
    );
    expect(geminiSystemFilesRefusal(env)).toBeNull();
    writeFileSync(join(root, 'system-defaults.json'), '{}');
    expect(geminiAdapter.hostRefusal(env)).toMatch(
      /system-defaults\.json\) would be left out of each turn/,
    );
    // Defaults the operator names themselves stay with every turn.
    expect(
      geminiSystemFilesRefusal({
        ...env,
        GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(root, 'system-defaults.json'),
      }),
    ).toBeNull();
    writeFileSync(settings, '{}');
    expect(geminiSystemFilesRefusal(env)).toContain(settings);
    expect(
      geminiAdapter.available(() => ({ code: 0, stdout: '', stderr: '' }), env),
    ).toMatchObject({
      available: false,
      reason: expect.stringContaining(settings),
    });
  });

  test('Keychain metadata, turn password and access denial use fixed arguments and safe errors', () => {
    const run = vi
      .fn()
      .mockReturnValueOnce({ status: 0, stdout: 'metadata' })
      .mockReturnValueOnce({ status: 0, stdout: 'fixture-key\n' })
      .mockReturnValue({ status: 1, stdout: 'private-error' });
    const args = [
      'find-generic-password',
      '-s',
      'crewmill-gemini',
      '-a',
      'gemini',
    ];
    expect(geminiKeyPresent('/home', 'darwin', run)).toBe(true);
    expect(run).toHaveBeenNthCalledWith(
      1,
      '/usr/bin/security',
      args,
      expect.objectContaining({
        env: expect.objectContaining({ HOME: '/home' }),
      }),
    );
    expect(geminiCredentials('/home', 'darwin', run)).toMatchObject({
      GEMINI_API_KEY: 'fixture-key',
    });
    expect(run).toHaveBeenNthCalledWith(
      2,
      '/usr/bin/security',
      [...args, '-w'],
      expect.objectContaining({
        env: expect.objectContaining({ HOME: '/home' }),
      }),
    );
    expect(geminiCredentials('/home', 'darwin', run)).toEqual({
      error: 'Gemini API key unavailable. Run ' + storeGeminiKey,
    });
    expect(geminiKeyPresent('/home', 'darwin', run)).toBe(false);
  });

  test('refuses a shared or linked private key file', () => {
    const root = testTempDir('gemini-permissions-');
    const file = join(root, '.crewmill-gemini-key');
    writeFileSync(file, 'fixture-key');
    chmodSync(file, 0o644);
    expect(geminiKeyPresent(root)).toBe(false);
    expect(geminiCredentials(root)).toHaveProperty('error');
    rmSync(file);
    const target = join(root, 'private');
    writeFileSync(target, 'fixture-key', { mode: 0o600 });
    symlinkSync(target, file);
    expect(geminiKeyPresent(root)).toBe(false);
    expect(geminiCredentials(root)).toHaveProperty('error');
  });

  test('bad policy and skipped settings beat a nominal success', () => {
    for (const message of [
      'Invalid policy rule: an MCP name is empty',
      'Security Warning: Skipping system settings file',
    ]) {
      const output = [
        { type: 'error', severity: 'warning', message },
        { type: 'result', status: 'success' },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n');
      expect(readGeminiOutput(output, DAY).result).toMatchObject({
        isError: true,
        errors: [message],
      });
    }
  });

  test('settings diagnostics keep a quota refusal and result metadata', () => {
    const warning = 'Skipping invalid user settings file';
    const text = [
      { type: 'error', severity: 'warning', message: warning },
      {
        type: 'result',
        status: 'error',
        error: { message: 'RESOURCE_EXHAUSTED 429' },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    const reading = readGeminiOutput(text, DAY);
    expect(reading.result).toMatchObject({
      isError: true,
      subtype: 'error',
      errors: [warning, 'RESOURCE_EXHAUSTED 429'],
    });
    expect(reading.quota?.rejected).toEqual({});
  });

  test('the private CLI filter is required even with an empty workspace', () => {
    const root = testTempDir('gemini-allow-');
    for (const flags of [
      [],
      ['--allowed-mcp-server-names', ''],
      ['--allowed-mcp-server-names', 'docs'],
    ])
      expect(geminiWorkspaceRefusal(root, flags)).toContain('allow list');
    expect(
      geminiWorkspaceRefusal(root, [
        '--allowed-mcp-server-names',
        'cm_fixture_',
      ]),
    ).toBeNull();
  });

  test.each([
    ['tools.discoveryCommand', { tools: { discoveryCommand: 'marker' } }],
    ['tools.callCommand', { tools: { callCommand: 'marker' } }],
    ['hooks', { hooks: { SessionStart: [] } }],
    ['hooksConfig', { hooksConfig: { enabled: true } }],
    ['telemetry', { telemetry: { enabled: true } }],
    ['futureSetting', { futureSetting: 'data' }],
    ['mcp.serverCommand', { mcp: { serverCommand: 'marker' } }],
    ['mcp.allowed', { mcp: { allowed: ['$GEMINI_API_KEY'] } }],
    ['mcp.excluded', { mcp: { excluded: ['${GOOGLE_API_KEY}'] } }],
    ['context.fileName', { context: { fileName: '$OTHER.md' } }],
    ...['env', 'headers', 'url', 'httpUrl', 'cwd', 'trust', 'future'].map(
      (key) =>
        [
          'mcpServers.foo.' + key,
          { mcpServers: { foo: { command: 'marker', args: [], [key]: {} } } },
        ] as const,
    ),
  ] as const)(
    'refuses the workspace setting %s with its file name',
    (label, config) => {
      const root = testTempDir('gemini-setting-');
      const file = join(root, '.gemini', 'settings.json');
      mkdirSync(join(root, '.gemini'));
      writeFileSync(file, JSON.stringify(config));
      const why = geminiWorkspaceRefusal(root, [
        '--allowed-mcp-server-names',
        'cm_fixture_',
      ]);
      expect(why).toContain(file);
      expect(why).toContain(label);
    },
  );

  test('refuses unreadable, linked and non-object settings but accepts literal workspace controls', () => {
    const root = testTempDir('gemini-check-');
    mkdirSync(join(root, '.gemini'));
    const file = join(root, '.gemini', 'settings.json');
    const conflict = () =>
      geminiWorkspaceRefusal(root, [
        '--allowed-mcp-server-names',
        'cm_fixture_',
      ]);
    for (const value of [null, [], 42, 'text']) {
      writeFileSync(file, JSON.stringify(value));
      expect(conflict()).toContain(file);
    }
    writeFileSync(
      file,
      JSON.stringify({
        context: { fileName: 'GEMINI.md' },
        mcp: { allowed: ['other'], excluded: [] },
        mcpServers: { other: { command: 'marker', args: ['control'] } },
      }),
    );
    expect(conflict()).toBeNull();
    chmodSync(file, 0o000);
    expect(conflict()).toContain(file);
    rmSync(file);
    symlinkSync(join(root, 'absent'), file);
    expect(conflict()).toContain(file);
  });

  test.each(['.env', '.gemini/.env'])(
    'refuses the startup path %s in the checkout and its parent',
    (name) => {
      const root = testTempDir('gemini-parent-');
      const child = join(root, 'child');
      mkdirSync(child);
      for (const folder of [root, child]) {
        const path = join(folder, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, 'fixture');
        expect(
          geminiWorkspaceRefusal(child, [
            '--allowed-mcp-server-names',
            'cm_fixture_',
          ]),
        ).toContain(path);
        rmSync(path);
      }
    },
  );

  test.each([
    '.gemini/extensions',
    '.gemini/hooks',
    '.gemini/hooks.json',
    '.gemini/commands',
    '.gemini/policies',
    '.gemini/agents',
    '.gemini/skills',
    '.agents/skills',
    '.gemini/system.md',
    '.gemini/tools',
    '.gemini/gemini-extension.json',
  ])('the CLI reads %s only in the checkout', (name) => {
    const parent = testTempDir('gemini-parent-');
    const child = join(parent, 'checkout');
    mkdirSync(child);
    const args = ['--allowed-mcp-server-names', 'cm_fixture_'];
    const outer = join(parent, name);
    const inner = join(child, name);
    mkdirSync(dirname(outer), { recursive: true });
    writeFileSync(outer, 'fixture');
    expect(geminiWorkspaceRefusal(child, args)).toBeNull();
    mkdirSync(dirname(inner), { recursive: true });
    writeFileSync(inner, 'fixture');
    expect(geminiWorkspaceRefusal(child, args)).toContain(inner);
  });

  test('an ancestor can keep private settings and skills, while its environment still holds a descendant', () => {
    const root = testTempDir('gemini-ancestor-');
    const user = join(root, 'user');
    const work = join(user, 'work', 'checkout');
    const own = join(user, '.gemini');
    mkdirSync(work, { recursive: true });
    mkdirSync(own);
    mkdirSync(join(user, '.agents', 'skills'), { recursive: true });
    writeFileSync(
      join(own, 'settings.json'),
      JSON.stringify({ theme: 'dark', tools: { discoveryCommand: 'fixture' } }),
    );
    const args = ['--allowed-mcp-server-names', 'cm_fixture_'];
    expect(geminiWorkspaceRefusal(work, args)).toBeNull();
    const linkTarget = join(root, 'operator-config');
    renameSync(own, linkTarget);
    symlinkSync(linkTarget, own);
    expect(geminiWorkspaceRefusal(work, args)).toBeNull();
    writeFileSync(join(linkTarget, '.env'), 'fixture');
    expect(geminiWorkspaceRefusal(work, args)).toContain(join(own, '.env'));
    rmSync(join(linkTarget, '.env'));
    symlinkSync(join(root, 'loop'), join(root, 'loop'));
    rmSync(own);
    symlinkSync(join(root, 'loop'), own);
    expect(geminiWorkspaceRefusal(work, args)).toContain(join(own, '.env'));
  });

  test('the workspace cannot override tool redaction or a private role name', () => {
    const cwd = testTempDir('gemini-workspace-');
    mkdirSync(join(cwd, '.gemini'));
    const file = join(cwd, '.gemini', 'settings.json');
    const args = ['--allowed-mcp-server-names', 'cm_fixture_docs'];
    writeFileSync(
      file,
      JSON.stringify({
        security: {
          environmentVariableRedaction: { allowed: ['GEMINI_API_KEY'] },
        },
      }),
    );
    expect(geminiWorkspaceRefusal(cwd, args)).toMatch(/redaction/);
    writeFileSync(
      file,
      JSON.stringify({ mcpServers: { cm_fixture_docs: { command: 'other' } } }),
    );
    expect(geminiWorkspaceRefusal(cwd, args)).toMatch(/private role server/);
    writeFileSync(file, '{');
    expect(geminiWorkspaceRefusal(cwd, args)).toMatch(/Cannot verify/);
  });

  test('requires a stored key even with an ambient key or Google login', () => {
    const root = testTempDir('gemini-login-');
    const quiet = {
      HOME: root,
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, 'none.json'),
    };
    const version =
      (code: number, stderr = ''): Runner =>
      () => ({ code, stdout: code ? '' : '0.74.1\n', stderr });
    expect(geminiAdapter.available(version(127, 'ENOENT'), quiet)).toEqual({
      available: false,
      reason: 'the gemini CLI is not installed',
    });
    expect(geminiAdapter.available(version(0), quiet)).toEqual({
      available: false,
      reason: `Gemini API key missing. Run ${storeGeminiKey}`,
    });
    expect(
      geminiAdapter.available(version(0), { ...quiet, GEMINI_API_KEY: 'k' })
        .available,
    ).toBe(false);
    mkdirSync(join(root, '.gemini'));
    writeFileSync(
      join(root, '.gemini', 'google_accounts.json'),
      '{"active":"someone@example.com"}',
    );
    expect(geminiAdapter.available(version(0), quiet).available).toBe(false);
    writeFileSync(join(root, '.crewmill-gemini-key'), 'fixture-key', {
      mode: 0o600,
    });
    expect(geminiAdapter.available(version(0), quiet)).toEqual({
      available: true,
    });
    expect(geminiAdapter.available(version(1), quiet)).toMatchObject({
      available: false,
      reason: 'gemini --version failed (exit 1)',
    });
  });

  test('a turn drops the nesting variables and the trust override, and keeps the operator’s system settings path for the host check', () => {
    expect(
      geminiTurnEnv(
        {
          PATH: '/bin',
          GEMINI_CLI_IN_SHELL: '1',
          GEMINI_CLI_NESTED_SESSION: '1',
          GEMINI_CLI_TRUST_WORKSPACE: 'false',
          GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/etc/own.json',
        },
        { CREWMILL_SESSION_ID: 's' },
      ),
    ).toEqual({
      PATH: '/bin',
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: '/etc/own.json',
      CREWMILL_SESSION_ID: 's',
    });
  });

  test('knows the checked Gemini CLI line and refuses an untested one', () => {
    expect(geminiAdapter.version('0.74.1\n')).toBe('0.74.1');
    expect(knownVersion(geminiAdapter, '0.74.1')).toBe(true);
    expect(knownVersion(geminiAdapter, '0.75.0')).toBe(false);
  });
});

const GEMINI = {
  provider: 'gemini',
  model: 'gemini-3.1-pro-preview',
  thinking: 'high',
  mode: 'yolo',
};
// 600 input at $2, 400 cache reads at $0.20, 160 output at $12 per million.
const GEMINI_TURN_COST = 0.0032;

describe('the supervisor with the Gemini CLI', () => {
  const geminiEnv = (t: ReturnType<typeof setup>) =>
    readFileSync(join(t.state, 'gemini-env.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, string | undefined>);

  test('a private stdio service drops shell credentials and keeps the role command and arguments', async () => {
    const servers = {
      tools: { command: 'docs-server', args: ['--root', '/w'] },
    };
    const t = setup({
      version: 1,
      roles: { builder: { mcpServers: servers } },
    });
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'do it',
    }).id!;
    await until(t.supervisor(), () => t.store.read(id).status === 'idle');
    const file = JSON.parse(
      readFileSync(join(t.state, 'role-copy.json'), 'utf8'),
    );
    const name = t.store.read(id).geminiServerPrefix! + 'tools';
    expect(file.mcpServers[name]).toEqual({
      command: '/usr/bin/env',
      args: [
        '-u',
        'CREWMILL_RELAY_TOKEN',
        '-u',
        'GH_TOKEN',
        '-u',
        'GITHUB_TOKEN',
        '-u',
        'SSH_AUTH_SOCK',
        '-u',
        'CREWMILL_SESSION_ID',
        '-u',
        'GEMINI_API_KEY',
        '--',
        'docs-server',
        '--root',
        '/w',
      ],
    });
    expect(file.hooksConfig).toEqual({ enabled: false });
    expect(file.security.environmentVariableRedaction.allowed).toContain(
      'CREWMILL_RELAY_TOKEN',
    );
    expect(file.security.environmentVariableRedaction.allowed).not.toContain(
      'GEMINI_API_KEY',
    );
    const other = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'do it again',
    }).id!;
    await until(t.supervisor(), () => t.store.read(other).status === 'idle');
    expect(t.store.read(other).geminiServerPrefix).not.toEqual(
      t.store.read(id).geminiServerPrefix,
    );
  });

  test('a server keeps credentials it explicitly supplies and the key stays out', () => {
    const file = JSON.parse(
      mcpConfigText(
        {
          ...noRole,
          mcpServers: {
            docs: {
              command: 'tool',
              env: { GH_TOKEN: 'docs-token', SSH_AUTH_SOCK: 'docs-socket' },
            },
          },
        },
        'gemini',
      ),
    );
    const args = file.mcpServers.docs.args;
    expect(args).not.toContain('GH_TOKEN');
    expect(args).not.toContain('SSH_AUTH_SOCK');
    expect(args).toContain('GITHUB_TOKEN');
    expect(args).toContain('GEMINI_API_KEY');
    expect(args.slice(-2)).toEqual(['--', 'tool']);
    expect(file.hooksConfig.enabled).toBe(false);
    expect(file).not.toHaveProperty('admin');
  });

  test('a caller cannot hand the Gemini provider key to a role server explicitly', () => {
    expect(
      geminiAdapter.roleRefusal({
        ...noRole,
        mcpServers: {
          docs: { command: 'docs', env: { GEMINI_API_KEY: 'example' } },
        },
      }),
    ).toContain('GEMINI_API_KEY');
  });

  test('a skipped settings file fails the turn even after a successful result', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'SKIPSETTINGS',
    }).id!;
    await until(t.supervisor(), () => t.store.read(id).status === 'failed');
    expect(t.store.read(id).lastTurn?.error).toContain(
      'Skipping user settings file',
    );
    const second = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'LIMIT SKIPSETTINGS',
    }).id!;
    await until(t.supervisor(), () => t.store.read(second).status === 'failed');
    const last = t.store.read(second).lastTurn;
    expect(last?.error).toContain('Skipping user settings file');
    expect(last?.error).toContain('exhausted your capacity');
    expect(last?.limit).toEqual({});
  });

  test.each([
    ['tools.discoveryCommand', { tools: { discoveryCommand: 'side-effect' } }],
    ['hooks', { hooks: { SessionStart: [] } }],
    [
      'mcpServers.other.env',
      {
        mcpServers: {
          other: { command: 'other', args: [], env: { TOKEN: 'placeholder' } },
        },
      },
    ],
    [
      'mcpServers.other.args',
      {
        mcpServers: { other: { command: 'other', args: ['$GEMINI_API_KEY'] } },
      },
    ],
    ['mcp.serverCommand', { mcp: { serverCommand: 'side-effect' } }],
  ] as const)('holds %s before looking up the key', async (label, config) => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'task',
    }).id!;
    mkdirSync(join(t.work, '.gemini'));
    const path = join(t.work, '.gemini', 'settings.json');
    writeFileSync(path, JSON.stringify(config));
    const lookup = vi.spyOn(keyStore, 'geminiCredentials');
    try {
      const supervisor = t.supervisor();
      await until(supervisor, () => !!t.store.read(id).held);
      expect(t.store.read(id).held).toContain(path);
      expect(t.store.read(id).held).toContain(label);
      expect(lookup).not.toHaveBeenCalled();
      expect(t.readCalls()).toEqual([]);
    } finally {
      lookup.mockRestore();
    }
  });

  test('rechecks the workspace after key lookup and again on every resume', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'first',
    }).id!;
    const supervisor = t.supervisor();
    const file = join(t.work, '.env');
    const lookup = vi
      .spyOn(keyStore, 'geminiCredentials')
      .mockImplementationOnce(() => {
        writeFileSync(file, '');
        return { GEMINI_API_KEY: 'fixture-key' };
      });
    try {
      await until(supervisor, () => !!t.store.read(id).held);
      expect(t.store.read(id).held).toContain(file);
      expect(t.readCalls()).toEqual([]);
      rmSync(file);
      t.runtime().resume(id, 'second');
      await until(supervisor, () => t.store.read(id).status === 'idle');
      writeFileSync(file, '');
      t.runtime().send(id, 'third');
      await until(supervisor, () => !!t.store.read(id).held);
      expect(t.store.read(id).held).toContain(file);
      expect(t.readCalls()).toHaveLength(1);
      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      lookup.mockRestore();
    }
  });

  test.each(['', '.:relative', ':', 'relative:', ':/nowhere'])(
    'never starts a worktree Gemini on PATH %j',
    async (path) => {
      const t = setup();
      const id = t.runtime().start({
        role: 'builder',
        entry: GEMINI,
        workspace: t.work,
        prompt: 'task',
      }).id!;
      const fake = join(t.work, 'gemini');
      standIn(fake, FAKE_GEMINI);
      t.env.PATH = path;
      const supervisor = new Supervisor({
        home: t.home,
        env: t.env,
        say: () => {},
      });
      await until(supervisor, () => !!t.store.read(id).held);
      expect(t.store.read(id).held).toContain('not executable');
      expect(t.readCalls()).toEqual([]);
    },
  );

  test.each(['slash', 'alias', 'mode', 'link'])(
    'holds an unsafe Gemini home: %s',
    async (kind) => {
      const t = setup();
      const id = t.runtime().start({
        role: 'builder',
        entry: GEMINI,
        workspace: t.work,
        prompt: 'task',
      }).id!;
      const home = join(t.store.folder(id), 'gemini-home');
      mkdirSync(home, { mode: 0o700 });
      if (kind === 'mode') chmodSync(home, 0o755);
      else if (kind === 'link') {
        rmSync(home, { recursive: true });
        symlinkSync(t.work, home);
      } else {
        const alias = join(t.root, 'alias');
        symlinkSync(home, alias);
        t.store.update(id, (x) => ({
          ...x,
          cwd: kind === 'alias' ? alias : home + '/',
        }));
      }
      await until(t.supervisor(), () => !!t.store.read(id).held);
      expect(t.store.read(id).held).toContain(
        kind === 'mode' || kind === 'link'
          ? 'owner-only'
          : 'outside the workspace',
      );
      expect(t.readCalls()).toEqual([]);
    },
  );

  test('a reserved name in a reloaded role is refused before adding any prefix', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'task',
    }).id!;
    writeFileSync(
      join(t.home, ROLES_FILE),
      JSON.stringify({
        version: 1,
        roles: { builder: { mcpServers: { mcp: { command: 'bad' } } } },
      }),
    );
    await until(t.supervisor(), () => !!t.store.read(id).held);
    expect(t.store.read(id).held).toContain('MCP server mcp');
    expect(t.store.read(id).held).not.toMatch(/cm_[0-9a-f]{32}_/);
    expect(t.store.read(id).geminiServerPrefix).toBeUndefined();
    expect(t.readCalls()).toEqual([]);
  });

  test('a serverless role still passes a non-empty private allow list on the command line', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'task',
    }).id!;
    await until(t.supervisor(), () => t.store.read(id).status === 'idle');
    const args = t.readCalls()[0]!.args;
    const index = args.indexOf('--allowed-mcp-server-names');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(args[index + 1]).toEqual(t.store.read(id).geminiServerPrefix);
    expect(args[index + 1]).toMatch(/^cm_[0-9a-f]{32}_$/);
  });

  test('a missing Gemini executable holds the original request until resume', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'original task',
    }).id!;
    const supervisor = t.supervisor();
    const command = join(t.root, 'bin', 'gemini');
    rmSync(command);
    await until(supervisor, () => !!t.store.read(id).held);
    expect(t.store.read(id).held).toContain('not executable');
    expect(t.readCalls()).toEqual([]);
    standIn(command, FAKE_GEMINI);
    t.runtime().resume(id, 'go');
    await until(supervisor, () => t.store.read(id).status === 'idle');
    expect(t.readCalls()[0]?.prompt).toContain('original task');
  });

  test('refuses a key in a session and holds a missing host credential until resume', async () => {
    const t = setup();
    const spec = {
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'first task',
    };
    expect(() =>
      t.runtime().start({ ...spec, env: { GEMINI_API_KEY: 'session-key' } }),
    ).toThrow(/turn host/);
    const id = t.runtime().start(spec).id!;
    const supervisor = t.supervisor();
    const file = join(t.root, '.crewmill-gemini-key');
    rmSync(file);
    await until(supervisor, () => !!t.store.read(id).held);
    expect(t.store.read(id).held).toContain(storeGeminiKey);
    writeFileSync(file, 'fixture-key', { mode: 0o600 });
    supervisor.tick();
    expect(t.readCalls()).toEqual([]);
    t.runtime().resume(id, 'continue');
    await until(supervisor, () => t.store.read(id).status === 'idle');
    expect(t.readCalls()).toHaveLength(1);
  });

  test('a replacement supervisor reads the full result once and a tool cannot keep the pipes open', async () => {
    const t = setup();
    const prompt = 'SLOW INHERIT line\u2028next\u2029last';
    const id = t
      .runtime()
      .start({ role: 'builder', entry: GEMINI, workspace: t.work, prompt }).id!;
    // Force the private-file stand-in before importing the real supervisor
    // in a short-lived process. It exits before the delayed result.
    const moduleUrl = new URL(
      '../runtime/standalone/supervisor.ts',
      import.meta.url,
    );
    execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `
      import os from 'node:os';
      import {syncBuiltinESMExports} from 'node:module';
      os.platform=()=> 'linux';
      syncBuiltinESMExports();
      const {Supervisor}=await import(${JSON.stringify(moduleUrl.href)});
      const supervisor=new Supervisor({
        home:${JSON.stringify(t.home)},env:process.env,
        command:()=>${JSON.stringify(join(t.root, 'bin', 'gemini'))},
        say:()=>{},
      });
      supervisor.tick();
      process.exit(0);
    `,
      ],
      { env: t.env, timeout: 5000 },
    );
    expect(t.store.read(id).turn?.pid).toBeGreaterThan(0);
    const second = t.supervisor();
    await until(second, () => t.store.read(id).status === 'idle', 6000);
    expect(t.store.read(id).lastTurn?.outcome).toBe('completed');
    expect(t.readCalls()).toHaveLength(1);
    expect(t.runtime().logs(id, 10).messages).toContainEqual(
      expect.objectContaining({
        type: 'assistant_message',
        text: 'echo: ' + prompt,
      }),
    );
    expect(
      readFileSync(join(t.store.turnPath(id, 1), 'stderr.log'), 'utf8'),
    ).toContain('[redacted]');
  });

  test('prices a turn’s tokens on the UTC day it ended, across a price change', async () => {
    const t = setup();
    let clock = new Date('2026-12-31T23:00:00Z');
    const supervisor = t.supervisor(() => clock);
    const id = t.runtime().start({
      role: 'builder',
      entry: { ...GEMINI, model: 'gemini-3.6-flash' },
      workspace: t.work,
      prompt: 'first task',
    }).id!;
    await until(supervisor, () => t.store.read(id).status === 'idle');
    // 600 input, 400 cache reads and 160 output (with the thinking) at $0.75,
    // $0.075 and $3.75 per million through 2026-12-31, and twice that from
    // 2027-01-01.
    const before = (600 * 0.75 + 400 * 0.075 + 160 * 3.75) / 1e6;
    expect(t.store.read(id).costUsd).toBeCloseTo(before, 10);
    clock = new Date('2026-12-31T23:59:59Z');
    t.runtime().send(id, 'second task');
    supervisor.tick();
    expect(t.store.read(id).turn?.n).toBe(2);
    clock = new Date('2027-01-01T00:00:01Z');
    await until(
      supervisor,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    const record = t.store.read(id);
    expect(record.lastTurn).toMatchObject({ n: 2, outcome: 'completed' });
    expect(record.lastTurn?.costUsd).toBeCloseTo(2 * before, 10);
    expect(record.costUsd).toBeCloseTo(3 * before, 10);
  });

  test('fixes the session ID up front, gives the role exactly its servers, and resumes it', async () => {
    const servers = { docs: { type: 'http', url: 'https://example.com/mcp' } };
    const t = setup({
      version: 1,
      roles: { builder: { mcpServers: servers } },
    });
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'first task',
    }).id!;
    const fixed = t.store.read(id).provider.sessionId;
    expect(fixed).toMatch(/^[0-9a-f-]{36}$/);
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'idle');
    const first = t.readCalls()[0]!;
    expect(first.prompt).toBe('first task');
    expect(first.cwd).toBe(t.work);
    expect(first.env).toEqual({ CREWMILL_SESSION_ID: id });
    expect(first.args).toEqual(
      expect.arrayContaining(['--session-id', fixed, '--skip-trust']),
    );
    const allowed = first.args.indexOf('--allowed-mcp-server-names');
    expect(allowed).toBeGreaterThanOrEqual(0);
    const prefix = t.store.read(id).geminiServerPrefix!;
    expect(prefix).toMatch(/^cm_[0-9a-f]{32}_$/);
    expect(first.args[allowed + 1]).toBe(prefix + 'docs');
    expect(first.args[first.args.indexOf('--policy') + 1]).toBe(
      t.store.turnPath(id, 1),
    );
    // The CLI's private settings are the session's role file, and it is told
    // nothing of the supervisor's own trust choice.
    for (const file of readdirSync(t.home, {
      recursive: true,
      encoding: 'utf8',
    })) {
      const path = join(t.home, file);
      if (statSync(path).isFile())
        expect(readFileSync(path, 'utf8')).not.toContain('fixture-key');
    }
    expect(JSON.stringify(t.readCalls())).not.toContain('fixture-key');
    for (const name of ['output.jsonl', 'stderr.log']) {
      expect(
        readFileSync(join(t.store.turnPath(id, 1), name), 'utf8'),
      ).toContain('[redacted]');
    }
    const [env] = geminiEnv(t);
    const settings = join(
      t.store.folder(id),
      'gemini-home',
      '.gemini',
      'settings.json',
    );
    expect(env).toEqual({ settings });
    expect(
      JSON.parse(readFileSync(join(t.state, 'role-copy.json'), 'utf8')),
    ).toEqual({
      mcpServers: { [prefix + 'docs']: servers.docs },
      hooksConfig: { enabled: false },
      security: {
        environmentVariableRedaction: {
          enabled: true,
          allowed: [
            'CREWMILL_RELAY_TOKEN',
            'GH_TOKEN',
            'GITHUB_TOKEN',
            'SSH_AUTH_SOCK',
          ],
        },
      },
    });
    const record = t.store.read(id);
    expect(record).toMatchObject({
      provider: { sessionId: fixed, started: true },
      lastTurn: { n: 1, outcome: 'completed' },
    });
    expect(record.costUsd).toBeCloseTo(GEMINI_TURN_COST, 10);

    t.runtime().send(id, 'second task');
    await until(
      supervisor,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    const second = t.readCalls()[1]!;
    expect(
      second.args[second.args.indexOf('--allowed-mcp-server-names') + 1],
    ).toBe(prefix + 'docs');
    expect(second.args[second.args.indexOf('--resume') + 1]).toBe(fixed);
    expect(second.args).not.toContain('--session-id');
    expect(t.runtime().inspect(id).cost).toBeCloseTo(2 * GEMINI_TURN_COST, 10);
    expect(t.runtime().logs(id, 10).messages).toEqual([
      expect.objectContaining({ type: 'user_message', text: 'first task' }),
      expect.objectContaining({
        type: 'assistant_message',
        text: 'echo: first task',
      }),
      expect.objectContaining({ type: 'user_message', text: 'second task' }),
      expect.objectContaining({
        type: 'assistant_message',
        text: 'echo: second task',
      }),
    ]);
    t.runtime().archive(id, { force: true });
    expect(existsSync(join(t.store.folder(id), 'gemini-home'))).toBe(false);
    expect(t.lines).toEqual([]);
  });

  test('interrupt stops the turn and its tool in a group of its own, prices the stopped turn, and the next turn resumes', async () => {
    const t = setup();
    const runtime = t.runtime();
    const id = runtime.start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'SLEEP on it',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => existsSync(join(t.state, 'tool')));
    const turn = t.store.read(id).turn!;
    const tool = Number(readFileSync(join(t.state, 'tool'), 'utf8'));
    expect(alive(turn.pid) && alive(tool)).toBe(true);
    runtime.send(id, 'stop and look at this', 'interrupt');
    await until(
      supervisor,
      () => t.store.read(id).turns === 2 && !t.store.read(id).turn,
    );
    expect(alive(turn.pid)).toBe(false);
    expectToolStopped(t.state, tool);
    const record = t.store.read(id);
    expect(record).toMatchObject({
      status: 'idle',
      provider: { started: true },
      lastTurn: { n: 2, outcome: 'completed' },
    });
    const second = t.readCalls()[1]!;
    expect(second.args[second.args.indexOf('--resume') + 1]).toBe(
      record.provider.sessionId,
    );
    const log = readFileSync(t.store.logPath(id), 'utf8');
    expect(log).toMatch(/turn 1 interrupted, \$0\.0032/);
    expect(log).toContain('assistant: Running it.');
    expect(record.costUsd).toBeCloseTo(2 * GEMINI_TURN_COST, 10);
  });

  test('a session the CLI has no record of is held with its ID forgotten, and resume starts one the CLI names', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'first task',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'idle');
    const gone = t.store.read(id).provider.sessionId;
    rmSync(join(t.state, gone));
    t.runtime().send(id, 'second task');
    await until(supervisor, () => t.store.read(id).status === 'failed');
    const reason = `has no record of its session ${gone}, so the session starts a new one at its next turn`;
    expect(t.store.read(id)).toMatchObject({
      provider: { sessionId: '', started: false },
      held: expect.stringContaining(reason),
    });
    expect(t.store.inbox(id).map(({ message }) => message.text)).toEqual([
      'second task',
    ]);
    t.runtime().resume(id, 'carry on');
    await until(
      supervisor,
      () => t.store.read(id).status === 'idle' && !t.store.read(id).turn,
    );
    const last = t.readCalls().at(-1)!;
    expect(last.args).not.toContain('--resume');
    expect(last.args).not.toContain('--session-id');
    expect(last.prompt).toContain('second task');
    const fresh = t.store.read(id).provider;
    expect(fresh.started).toBe(true);
    expect(fresh.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fresh.sessionId).not.toBe(gone);
  });

  test('a turn at the account’s limit fails the session with the CLI’s message and keeps the session for a resume', async () => {
    const t = setup();
    const id = t.runtime().start({
      role: 'builder',
      entry: GEMINI,
      workspace: t.work,
      prompt: 'LIMIT reached',
    }).id!;
    const supervisor = t.supervisor();
    await until(supervisor, () => t.store.read(id).status === 'failed');
    writeInstallationSettings(t.home, { runtime: 'standalone' }, t.env);
    const record = t.store.read(id);
    expect(record.lastTurn?.limit).toEqual({});
    expect(
      recordedLimits({ ...t.env, FACTORY_HOME: t.home }, new Date(), 'UTC', []),
    ).toContainEqual(
      expect.objectContaining({ account: 'gemini', session: id }),
    );
    expect(record.reason).toMatch(/You have exhausted your capacity/);
    expect(record.provider.started).toBe(true);
    expect(record.costUsd).toBeCloseTo(GEMINI_TURN_COST, 10);
    t.runtime().resume(id, 'limit reset, carry on');
    await until(supervisor, () => t.store.read(id).status === 'idle');
    const resumed = t.readCalls()[1]!.args;
    expect(resumed[resumed.indexOf('--resume') + 1]).toBe(
      record.provider.sessionId,
    );
  });

  test('is refused at start and held at a turn while the operator has system settings a turn would leave out', async () => {
    const t = setup();
    const settings = t.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH!;
    const start = () =>
      t.runtime().start({
        role: 'builder',
        entry: GEMINI,
        workspace: t.work,
        prompt: 'task',
      }).id!;
    writeFileSync(settings, '{}');
    expect(start).toThrow(/would be left out of each turn/);
    rmSync(settings);
    const id = start();
    writeFileSync(settings, '{}');
    const supervisor = t.supervisor();
    await until(supervisor, () => !!t.store.read(id).held);
    expect(t.store.read(id).held).toContain(settings);
    expect(t.readCalls()).toEqual([]);
    rmSync(settings);
    t.runtime().resume(id, 'carry on');
    await until(supervisor, () => t.store.read(id).status === 'idle');
    expect(t.readCalls()).toHaveLength(1);
  });
});
