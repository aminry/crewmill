// Cost and usage readings on the standalone runtime (step D8 of
// docs/plans/easy-setup-and-runtimes.md, "Cost and usage"): each turn's
// tokens by billing class and cost from the CLI's JSON output, the account's
// quota from its `rate_limit_event`s, and a refusal at the usage limit, read
// back by the cost report, the collect job's quota poll and routing.
//
// The stand-in `claude` answers in Claude Code's stream-json shape with the
// counts two real `claude -p` turns reported (Claude Code 2.1.358, Claude
// Haiku 5.5, a first turn and a `--resume`), and with the refusal a real
// session got at its weekly limit.
import { writeInstallationSettings } from '../runtime/settings.ts';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { refreshAccounts, type Entry } from '../capacity.ts';
import {
  dayReport,
  render,
  STANDALONE_NOTE,
  takeSnapshot,
  type Snapshot,
} from '../cost.ts';
import type { ContextDirs } from '../context.ts';
import { emptyState } from '../fold.ts';
import {
  limitOf,
  recordedLimits,
  RESUME_AFTER_MIN,
  resumeLimited,
} from '../limit-resume.ts';
import { factoryPaths } from '../log.ts';
import { PROJECT } from '../project.ts';
import { Router } from '../router.ts';
import { realRunner } from '../runner.ts';
import { createRuntime } from '../runtime/index.ts';
import {
  readClaudeOutput,
  readRateLimit,
} from '../runtime/standalone/claude.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { Supervisor } from '../runtime/standalone/supervisor.ts';
import { turnTokens, type ModelTotals } from '../runtime/standalone/usage.ts';
import {
  readSessionTokens,
  STANDALONE_MISSING,
  taskUsageReader,
} from '../tokens.ts';
import { collectUsage, readUsage } from '../usage.ts';

const MODEL = 'claude-haiku-5-5';
/** What each real turn added to the session's `modelUsage`, and its cost. */
const TURNS = [
  {
    inputTokens: 1209,
    outputTokens: 18,
    cacheReadInputTokens: 12023,
    cacheCreationInputTokens: 16785,
    cacheCreationEphemeral5mInputTokens: 0,
    cacheCreationEphemeral1hInputTokens: 16785,
    costUSD: 0.00360713,
  },
  {
    inputTokens: 2,
    outputTokens: 3,
    cacheReadInputTokens: 28807,
    cacheCreationInputTokens: 39,
    cacheCreationEphemeral5mInputTokens: 0,
    cacheCreationEphemeral1hInputTokens: 39,
    costUSD: 0.00029757,
  },
];
/** The wording and refusal a real Claude Code session got at its weekly limit. */
const LIMIT_TEXT =
  "You've hit your weekly limit · resets Dec 21 at 11pm (America/Los_Angeles)";

// Each turn reads its quota and clock from $FAKE_CONFIG, adds the next real
// turn's counts to the session's totals (kept in $FAKE_STATE), and answers. A
// prompt with LIMIT is refused at the weekly limit (or `limitType`), as the
// real CLI did.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const prompt = fs.readFileSync(0, 'utf8');
const config = JSON.parse(fs.readFileSync(process.env.FAKE_CONFIG, 'utf8'));
const id = flag('--resume') || flag('--session-id');
const file = process.env.FAKE_STATE + '/' + id + '.json';
const was = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { turn: 0, cost: 0, usage: {} };
const out = (event) => process.stdout.write(JSON.stringify({ ...event, session_id: id, written_at: config.at }) + '\\n');
out({ type: 'system', subtype: 'init', mcp_servers: [] });
if (prompt.includes('LIMIT')) {
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: config.weekReset, rateLimitType: config.limitType || 'seven_day', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false } });
  out({ type: 'assistant', message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: config.limitText }] }, error: 'rate_limit' });
  // The last result's total read back a hair under, as a real 0.0039042800000000004 came back 0.00390428.
  out({ type: 'result', subtype: 'success', is_error: true, total_cost_usd: was.cost * (1 - 1e-13), modelUsage: was.usage, result: config.limitText });
  process.exit(1);
}
// Each model of the turn adds its next real counts; with OMIT the second model
// is not used and its totals are left out of the result, as a CLI may.
const omit = prompt.includes('OMIT') && config.second;
const usage = { ...was.usage };
let cost = was.cost;
for (const model of [config.model, ...(config.second ? [config.second] : [])]) {
  if (omit && model === config.second) continue;
  const add = model === config.model ? config.turns[was.turn % config.turns.length] : config.secondTurn;
  const prev = usage[model] || {};
  const sum = {};
  for (const [key, value] of Object.entries(add)) sum[key] = (prev[key] || 0) + value;
  usage[model] = { ...sum, contextWindow: 1000000, canonicalModel: model, provider: 'firstParty', costBasis: 'list' };
  cost += add.costUSD;
}
const now = { turn: was.turn + 1, cost, usage };
fs.writeFileSync(file, JSON.stringify(now));
out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: config.fiveReset, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false,
  unifiedWindows: { five_hour: { utilization: config.five, resetsAt: config.fiveReset, status: 'allowed' }, seven_day: { utilization: config.week, resetsAt: config.weekReset, status: 'allowed' } } } });
// With OVERAGE the week is refused, and the turn still completes on overage.
if (prompt.includes('OVERAGE'))
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: config.weekReset, rateLimitType: 'seven_day', overageStatus: 'allowed', isUsingOverage: true } });
out({ type: 'assistant', message: { model: config.model, role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
const reported = omit ? Object.fromEntries(Object.entries(usage).filter(([model]) => model !== config.second)) : usage;
out({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: now.cost, modelUsage: reported, result: 'ok' });
`;

const NOW = new Date('2026-12-25T18:09:21.000Z');
const DAY = '2026-12-25';
const epoch = (iso: string) => Date.parse(iso) / 1000;
const FIVE_RESET = '2026-12-25T21:00:00.000Z';
const WEEK_RESET = '2026-12-29T07:00:00.000Z';

const OPUS: Entry = {
  provider: 'claude',
  model: 'claude-opus-5-5',
  thinking: 'high',
  mode: 'auto',
};
const SOL: Entry = {
  provider: 'codex',
  model: 'gpt-6.2-sol',
  thinking: 'high',
  mode: 'auto-review',
};

function setup() {
  const root = realpathSync(testTempDir('standalone-usage-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  const work = join(root, 'work');
  for (const folder of [home, bin, state, work]) mkdirSync(folder);
  const claude = join(bin, 'claude');
  standIn(claude, FAKE_CLAUDE);
  const config = join(root, 'config.json');
  const configure = (
    quota: { five: number; week: number } & Record<string, unknown>,
  ) =>
    writeFileSync(
      config,
      JSON.stringify({
        at: NOW.toISOString(),
        model: MODEL,
        turns: TURNS,
        limitText: LIMIT_TEXT,
        fiveReset: epoch(FIVE_RESET),
        weekReset: epoch(WEEK_RESET),
        ...quota,
      }),
    );
  configure({ five: 0.49, week: 0.27 });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
    FAKE_STATE: state,
    FAKE_CONFIG: config,
    // The installation the factory's readers find the sessions in.
    FACTORY_INSTALLATION_HOME: home,
  };
  const now = () => NOW;
  const supervisor = new Supervisor({
    home,
    env,
    command: () => claude,
    now,
    say: () => {},
  });
  writeInstallationSettings(home, { runtime: 'standalone' }, env);
  const runtime = createStandaloneRuntime({
    home,
    run: realRunner,
    env,
    now,
  });
  const store = createSessionStore({ home, env });
  /** Tick until the session has ended `turns` turns. */
  const turns = async (id: string, count: number) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      supervisor.tick();
      const record = store.read(id);
      if (record.turns >= count && !record.turn) return record;
      if (Date.now() > deadline) throw new Error('timed out waiting for turns');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const start = () =>
    runtime.start({
      role: 'platform-a',
      entry: { provider: 'claude', model: MODEL, mode: 'auto' },
      workspace: work,
      labels: { team: PROJECT.team, role: 'platform-a' },
      prompt: 'first',
    }).id!;
  const dirs: ContextDirs = {
    agentsDir: join(root, 'paseo-agents'),
    projectsDir: join(root, 'claude-projects'),
    codexSessionsDir: join(root, 'codex'),
    standaloneHome: home,
  };
  return { root, home, env, runtime, store, turns, start, configure, dirs };
}

/** The two real turns' counts, summed: what a day of both holds. */
const BOTH = {
  input: 1211,
  cacheWrite: 16824,
  cacheRead: 40830,
  output: 21,
};

describe("Claude Code's stream-json, read for cost and quota", () => {
  test("a result's modelUsage is the session's tokens by billing class, and a rate_limit_event its quota windows", () => {
    const reading = readClaudeOutput(
      [
        JSON.stringify({
          type: 'system',
          subtype: 'init',
          session_id: 's1',
          mcp_servers: [],
        }),
        // As the real CLI wrote it on 2026-12-25.
        JSON.stringify({
          type: 'rate_limit_event',
          rate_limit_info: {
            status: 'allowed',
            resetsAt: 1798232400,
            rateLimitType: 'five_hour',
            overageStatus: 'rejected',
            isUsingOverage: false,
            unifiedWindows: {
              five_hour: {
                utilization: 0.49,
                resetsAt: 1798232400,
                status: 'allowed',
              },
              seven_day: {
                utilization: 0.27,
                resetsAt: 1798527600,
                status: 'allowed',
              },
            },
          },
          session_id: 's1',
          written_at: '2026-12-25T18:09:21.898Z',
        }),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 's1',
          total_cost_usd: 0.00360713,
          modelUsage: {
            [MODEL]: {
              ...TURNS[0],
              contextWindow: 1000000,
              costBasis: 'list',
            },
            // Counts that are not whole numbers are left out, not zero.
            odd: { inputTokens: -1, outputTokens: 0, cacheReadInputTokens: 0 },
          },
        }),
      ].join('\n'),
    );
    expect(reading.quota).toEqual({
      observedAt: '2026-12-25T18:09:21.898Z',
      windows: [
        { window: '5-hour', usedPct: 49, resetsAt: '2026-12-25T21:00:00.000Z' },
        { window: 'weekly', usedPct: 27, resetsAt: '2026-12-29T07:00:00.000Z' },
      ],
    });
    expect(reading.result?.modelUsage).toEqual({
      [MODEL]: {
        input: 1209,
        cacheWrite5m: 0,
        cacheWrite1h: 16785,
        cacheRead: 12023,
        output: 18,
        costUsd: 0.00360713,
      },
    });
  });

  test("a refusal at the limit is that window used up, until the provider's reset", () => {
    // The rate_limit_info a real session was refused with, on 2026-12-19.
    const refused = {
      status: 'rejected',
      resetsAt: 1797922800,
      rateLimitType: 'seven_day',
      overageStatus: 'rejected',
      isUsingOverage: false,
    };
    expect(readRateLimit(refused, '2026-12-19T15:40:40.611Z')).toEqual({
      observedAt: '2026-12-19T15:40:40.611Z',
      windows: [
        {
          window: 'weekly',
          usedPct: 100,
          resetsAt: '2026-12-22T07:00:00.000Z',
        },
      ],
      rejected: { resetsAt: '2026-12-22T07:00:00.000Z' },
    });
    // Even when the windows it lists put the week under 100%.
    expect(
      readRateLimit({
        ...refused,
        unifiedWindows: {
          seven_day: { utilization: 0.97, resetsAt: 1797922800 },
          five_hour: { utilization: 0.4, resetsAt: 1797700000 },
        },
      })?.windows,
    ).toEqual([
      { window: '5-hour', usedPct: 40, resetsAt: '2026-12-19T17:06:40.000Z' },
      { window: 'weekly', usedPct: 100, resetsAt: '2026-12-22T07:00:00.000Z' },
    ]);
    // A per-model window does not route; with nothing else there is no reading.
    expect(
      readRateLimit({
        status: 'allowed',
        rateLimitType: 'seven_day_opus',
        utilization: 0.5,
        resetsAt: 1797922800,
      }),
    ).toBeNull();
    // A refusal on one gives no reading either, but binds the account until
    // its reset, as the refusal's wording does on Paseo; so does one of a
    // type the factory does not know.
    for (const type of ['seven_day_opus', 'overage'])
      expect(readRateLimit({ ...refused, rateLimitType: type })).toEqual({
        windows: [],
        rejected: { resetsAt: '2026-12-22T07:00:00.000Z' },
      });
    // A refusal that names no window binds the account, with no window to fill.
    expect(readRateLimit({ status: 'rejected', resetsAt: 1797922800 })).toEqual(
      {
        windows: [],
        rejected: { resetsAt: '2026-12-22T07:00:00.000Z' },
      },
    );
  });

  test("a turn counts what the session's totals grew by: a stopped turn's in the next, all of them after a restart", () => {
    const totals = (n: number, cost?: number): ModelTotals => ({
      input: n,
      cacheWrite5m: n,
      cacheWrite1h: n,
      cacheRead: n,
      output: n,
      ...(cost === undefined ? {} : { costUsd: cost }),
    });
    // The first turn: all of it.
    expect(turnTokens(undefined, { m: totals(10, 0.1) })).toEqual({
      m: totals(10, 0.1),
    });
    // A later result after a stopped turn: both turns' growth, once.
    expect(
      turnTokens({ m: totals(10, 0.1) }, { m: totals(25, 0.25) }).m,
    ).toMatchObject({ input: 15, output: 15 });
    expect(
      turnTokens({ m: totals(10, 0.1) }, { m: totals(25, 0.25) }).m!.costUsd,
    ).toBeCloseTo(0.15, 10);
    // The same cost in other last digits is no restart.
    expect(
      turnTokens(
        { m: totals(10, 0.0039042800000000004) },
        { m: totals(12, 0.00390428) },
      ),
    ).toEqual({ m: { ...totals(2), costUsd: 0 } });
    // Totals that went down started again: all of them are new.
    expect(turnTokens({ m: totals(10, 0.1) }, { m: totals(4, 0.04) })).toEqual({
      m: totals(4, 0.04),
    });
    // No growth adds nothing; a cost with no known start is left to the price table.
    expect(turnTokens({ m: totals(10, 0.1) }, { m: totals(10, 0.1) })).toEqual(
      {},
    );
    expect(turnTokens({ m: totals(10) }, { m: totals(12, 0.2) })).toEqual({
      m: totals(2),
    });
  });
});

describe('the standalone runtime records each turn for the cost report and routing', () => {
  test('the watch job resumes a standalone builder at its limit once the limit has reset, once, and never one a newer session replaced', async () => {
    const t = setup();
    const id = t.start();
    await t.turns(id, 1);
    t.runtime.send(id, 'LIMIT');
    await t.turns(id, 2);
    expect(t.runtime.list()[0]!.status).toBe('error');
    const root = join(t.root, 'watch');
    mkdirSync(root);
    const lines: string[] = [];
    const resume = (minutes: number) =>
      resumeLimited({
        run: realRunner,
        runtime: t.runtime,
        now: new Date(Date.parse(WEEK_RESET) + minutes * 60_000),
        root,
        env: t.env,
        out: (line) => lines.push(line),
      });
    const waiting = () => t.store.inbox(id).map(({ message }) => message.text);

    // Before the reset, and in the minutes after it: nothing is sent.
    resume(-60);
    resume(RESUME_AFTER_MIN - 1);
    expect(waiting()).toEqual([]);

    // A newer session of the same role has replaced it: it is left alone.
    const newer = t.start();
    t.store.update(newer, (record) => ({
      ...record,
      createdAt: new Date(NOW.getTime() + 60_000).toISOString(),
    }));
    resume(RESUME_AFTER_MIN + 1);
    expect(waiting()).toEqual([]);
    t.runtime.archive(newer, { force: true, keepWorkspace: true });

    // Past the reset and its margin: one prompt, queued for the next turn.
    resume(RESUME_AFTER_MIN + 1);
    expect(waiting()).toEqual([expect.stringMatching(/^WATCH: limit reset/)]);
    expect(lines).toEqual([
      expect.stringMatching(
        new RegExp(`^limit reset: resumed platform-a ${id.slice(0, 8)} `),
      ),
    ]);
    expect(t.runtime.list().find((one) => one.id === id)?.status).toBe(
      'running',
    );
    // Once per reset: a later pass sends nothing more.
    t.store.update(id, (record) => ({ ...record, status: 'failed' }));
    resume(RESUME_AFTER_MIN + 30);
    expect(waiting()).toHaveLength(1);
  });

  test("a session's turns keep their tokens by billing class per day, and the cost report shows them with Claude Code's classes", async () => {
    const t = setup();
    const id = t.start();
    await t.turns(id, 1);
    t.runtime.send(id, 'second');
    const record = await t.turns(id, 2);
    // The CLI's cumulative counts, and the turns' growth on the day they ended.
    expect(record.providerUsage?.[MODEL]).toMatchObject({
      input: 1211,
      cacheWrite1h: 16824,
      cacheRead: 40830,
      output: 21,
    });
    expect(record.tokens?.[DAY]?.[MODEL]).toMatchObject({
      input: 1211,
      cacheWrite5m: 0,
      cacheWrite1h: 16824,
      cacheRead: 40830,
      output: 21,
    });
    expect(record.costUsd).toBeCloseTo(0.0039047, 10);

    // The cost report's token reading lists the session with the same classes.
    const tokens = readSessionTokens(t.dirs, [DAY], PROJECT.team);
    expect(tokens[id]).toMatchObject({
      role: 'platform-a',
      provider: 'claude',
      runtime: 'standalone',
      days: { [DAY]: { ...BOTH, unpriced: 0 } },
    });
    // The CLI's own list-price cost, which the price table agrees with.
    expect(tokens[id]!.days![DAY]!.dollars).toBeCloseTo(0.003905, 6);
    // Another team's sessions and other days are not read.
    expect(readSessionTokens(t.dirs, [DAY], 'other-team')).toEqual({});
    expect(readSessionTokens(t.dirs, ['2026-12-26'], PROJECT.team)).toEqual({});
    // The task runner reads a task's lifetime tokens the same way.
    expect(
      taskUsageReader(t.dirs, PROJECT.team)(
        id,
        'claude',
        Date.parse(record.createdAt),
      ),
    ).toMatchObject(BOTH);

    // The snapshot reads its dollars, the archived session's included, once.
    const paths = factoryPaths({ FACTORY_HOME: join(t.root, 'factory') });
    const deps = {
      paths,
      run: realRunner,
      runtime: t.runtime,
      now: () => NOW,
      dirs: t.dirs,
    };
    const first = takeSnapshot(deps);
    expect(first.agents[id]).toMatchObject({
      role: 'platform-a',
      model: MODEL,
    });
    expect(first.agents[id]!.cost).toBeCloseTo(0.0039047, 10);
    t.runtime.archive(id, { keepWorkspace: true });
    expect(takeSnapshot(deps).agents[id]).toMatchObject({ closed: true });
    expect(takeSnapshot(deps).agents[id]).toBeUndefined();

    const report = dayReport([first] as Snapshot[], emptyState(), DAY, {
      tokenDays: [DAY],
      tokens,
    });
    expect(Object.values(report.tokens.byRole)).toEqual([
      { ...BOTH, dollars: expect.any(Number), unpriced: 0 },
    ]);
    expect(report.tokens.byProvider).toHaveProperty('claude');
    expect(report.tokens.standalone).toBe(1);
    const text = render([report], `Cost, ${DAY} (UTC)`);
    expect(text).toContain('## Tokens by billing class');
    expect(text).toContain(STANDALONE_NOTE);
    expect(text).not.toContain('Not readable');

    // A session whose turns kept no counts (they predate them), or none the
    // record holds whole, is not readable, never zero.
    t.store.update(id, (current) => {
      const next = { ...current };
      delete next.tokens;
      return next;
    });
    expect(readSessionTokens(t.dirs, [DAY], PROJECT.team)[id]).toEqual({
      role: 'platform-a',
      provider: 'claude',
      runtime: 'standalone',
      unreadable: { reason: STANDALONE_MISSING, days: [DAY] },
    });
    t.store.update(id, (current) => ({
      ...current,
      tokens: {
        [DAY]: {
          [MODEL]: { ...current.providerUsage![MODEL]!, input: Number.NaN },
        },
      },
    }));
    expect(
      readSessionTokens(t.dirs, [DAY], PROJECT.team)[id]?.unreadable,
    ).toEqual({ reason: STANDALONE_MISSING, days: [DAY] });
  });

  test("the account's quota comes from the turns' rate-limit readings, for the collect job's poll", async () => {
    const t = setup();
    const id = t.start();
    await t.turns(id, 1);
    expect(t.runtime.usage()).toEqual([
      {
        host: 'local',
        account: 'claude',
        window: '5-hour',
        usedPct: 49,
        resetsAt: FIVE_RESET,
        observedAt: NOW.toISOString(),
      },
      {
        account: 'claude',
        window: 'weekly',
        usedPct: 27,
        resetsAt: WEEK_RESET,
        observedAt: NOW.toISOString(),
        host: 'local',
      },
    ]);
    // The collect job's poll keeps them, as it keeps Paseo's.
    const root = join(t.root, 'installation');
    mkdirSync(root);
    collectUsage(
      root,
      realRunner,
      () => NOW,
      () => true,
      () => {},
      () => null,
      t.runtime,
    );
    expect(readUsage(root, NOW).map((one) => one.usedPct)).toEqual([49, 27]);
    expect(readUsage(root, NOW).map((one) => one.host)).toEqual([
      'local',
      'local',
    ]);
    t.store.update(id, (current) => ({ ...current, host: 'runner-1' }));
    expect(t.runtime.usage().map((one) => one.host)).toEqual([
      'runner-1',
      'runner-1',
    ]);
    // A reading the record does not hold whole is no reading.
    t.store.update(id, (current) => ({
      ...current,
      quota: {
        observedAt: NOW.toISOString(),
        windows: [
          { window: '5-hour', usedPct: 140, resetsAt: FIVE_RESET },
          { window: 'weekly', usedPct: 30, resetsAt: 'soon' },
        ],
      },
    }));
    expect(t.runtime.usage()).toEqual([]);
    // The cost and usage jobs run on an installation set to the standalone runtime.
    expect(
      createRuntime({
        run: realRunner,
        kind: 'standalone',
        root: t.home,
        env: t.env,
      }).kind,
    ).toBe('standalone');
  });

  test('routing moves off an account whose standalone session hit its usage limit', async () => {
    const t = setup();
    const id = t.start();
    await t.turns(id, 1);
    const routes = { 'backend-a': [OPUS, SOL] };
    const route = (accounts: ReturnType<typeof refreshAccounts>) =>
      new Router({
        routes,
        accounts,
        usage: t.runtime.usage(),
        history: [],
        now: NOW,
      }).route('backend-a')?.entry;
    const capacity = join(t.root, 'capacity');
    mkdirSync(capacity);
    // During a runtime switch, the installation can still hold standalone
    // history while Paseo is authoritative.
    writeInstallationSettings(t.home, { runtime: 'paseo' }, t.env);
    expect(() => readSessionTokens(t.dirs, [DAY], PROJECT.team)).toThrow(
      /Paseo session store/,
    );
    expect(() => recordedLimits(t.env, NOW)).toThrow(/Paseo session store/);
    writeInstallationSettings(t.home, { runtime: 'standalone' }, t.env);
    // This is evidence of an installation that had Paseo history, even
    // when standalone is now serving its own sessions.
    mkdirSync(t.dirs.agentsDir + '.migrated');
    expect(() => readSessionTokens(t.dirs, [DAY], PROJECT.team)).toThrow(
      /Paseo session store/,
    );
    rmSync(t.dirs.agentsDir + '.migrated', { recursive: true });
    // Before the limit: Claude has room and comes first.
    expect(recordedLimits(t.env, NOW)).toEqual([]);
    expect(
      route(refreshAccounts(capacity, recordedLimits(t.env, NOW), NOW)),
    ).toEqual(OPUS);

    const spent = t.store.read(id).costUsd;
    t.runtime.send(id, 'LIMIT');
    const record = await t.turns(id, 2);
    expect(record.status).toBe('failed');
    // The refused turn cost nothing: its total is the last one, not a restart.
    expect(record.lastTurn!.costUsd).toBeLessThan(1e-9);
    expect(record.costUsd).toBeCloseTo(spent, 9);
    expect(record.lastTurn).toMatchObject({
      outcome: 'failed',
      error: LIMIT_TEXT,
      limit: { resetsAt: WEEK_RESET },
    });
    expect(t.runtime.list()[0]!.status).toBe('error');
    // The limit, until the provider's reset, for the session and the account.
    expect(limitOf(id, t.env)?.toISOString()).toBe(WEEK_RESET);
    const seen = recordedLimits(t.env, NOW);
    expect(seen).toEqual([
      {
        account: 'claude',
        until: new Date(WEEK_RESET),
        seen: NOW,
        session: id,
      },
    ]);
    const accounts = refreshAccounts(capacity, seen, NOW);
    expect(accounts.claude?.until).toBe(WEEK_RESET);
    expect(route(accounts)).toEqual(SOL);
    // The refusal also reads as the week used up, so the quota poll alone moves it too.
    expect(
      t.runtime.usage().find((one) => one.window === 'weekly')?.usedPct,
    ).toBe(100);
    expect(route({})).toEqual(SOL);
    // Past the reset the limit is gone.
    expect(recordedLimits(t.env, new Date(WEEK_RESET))).toEqual([]);
  });

  test('a refusal on a per-model window binds the account too, by the refusal and by its wording alike', async () => {
    const t = setup();
    t.configure({
      five: 0.49,
      week: 0.27,
      limitType: 'seven_day_opus',
      limitText:
        "You've hit your Opus limit · resets Dec 28 at 11pm (America/Los_Angeles)",
    });
    const id = t.start();
    await t.turns(id, 1);
    t.runtime.send(id, 'LIMIT');
    const record = await t.turns(id, 2);
    expect(record.lastTurn?.limit).toEqual({ resetsAt: WEEK_RESET });
    expect(recordedLimits(t.env, NOW)).toEqual([
      {
        account: 'claude',
        until: new Date(WEEK_RESET),
        seen: NOW,
        session: id,
      },
    ]);
    // Read from the wording alone, the same limit: one rule for both signals.
    t.store.update(id, (current) => ({
      ...current,
      lastTurn: { ...current.lastTurn!, limit: undefined },
    }));
    expect(
      recordedLimits(t.env, NOW, 'America/Los_Angeles').map((one) =>
        one.until.toISOString(),
      ),
    ).toEqual([WEEK_RESET]);
    // The refusal gives no quota reading: its window is not the account's.
    expect(t.runtime.usage().map((one) => one.usedPct)).toEqual([49, 27]);
  });

  test('a turn that completed after a refusal (on overage) records no limit', async () => {
    const t = setup();
    const id = t.start();
    await t.turns(id, 1);
    t.runtime.send(id, 'OVERAGE');
    const record = await t.turns(id, 2);
    expect(record.status).toBe('idle');
    expect(record.lastTurn).toMatchObject({ outcome: 'completed' });
    expect(record.lastTurn?.limit).toBeUndefined();
    expect(limitOf(id, t.env)).toBeNull();
    expect(recordedLimits(t.env, NOW)).toEqual([]);
    // The refused week still reads as used up, for the router's own 100% rule.
    expect(
      t.runtime.usage().find((one) => one.window === 'weekly')?.usedPct,
    ).toBe(100);
  });

  test('a model a result leaves out keeps its totals, so its tokens are not counted again when it comes back', async () => {
    const t = setup();
    const SECOND = 'claude-sonnet-5-5';
    const each = {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 100,
      cacheCreationInputTokens: 0,
      cacheCreationEphemeral5mInputTokens: 0,
      cacheCreationEphemeral1hInputTokens: 0,
      costUSD: 0.0001,
    };
    t.configure({ five: 0.49, week: 0.27, second: SECOND, secondTurn: each });
    const id = t.start();
    await t.turns(id, 1);
    // A turn that does not use the second model, whose result leaves it out.
    t.runtime.send(id, 'OMIT');
    await t.turns(id, 2);
    t.runtime.send(id, 'third');
    const record = await t.turns(id, 3);
    // Two turns used it: twice its counts, not three times.
    expect(record.tokens?.[DAY]?.[SECOND]).toMatchObject({
      input: 20,
      output: 10,
      cacheRead: 200,
    });
    expect(record.tokens?.[DAY]?.[SECOND]?.costUsd).toBeCloseTo(0.0002, 10);
    expect(record.providerUsage?.[SECOND]).toMatchObject({ input: 20 });
  });

  test("a limit named only in the turn's error is read from its wording", async () => {
    const t = setup();
    const id = t.start();
    await t.turns(id, 1);
    // A turn that ended with the limit's wording and no refusal event.
    t.store.update(id, (record) => ({
      ...record,
      status: 'failed',
      lastTurn: {
        n: 2,
        outcome: 'failed',
        endedAt: '2026-12-19T15:40:40.611Z',
        costUsd: 0,
        error: `API Error: 429; ${LIMIT_TEXT}`,
      },
    }));
    const now = new Date('2026-12-19T16:00:00.000Z');
    expect(limitOf(id, t.env)?.toISOString()).toBe('2026-12-22T07:00:00.000Z');
    expect(recordedLimits(t.env, now, 'America/Los_Angeles')).toMatchObject([
      { account: 'claude', session: id },
    ]);
    // A session that runs a turn again is past it.
    t.store.update(id, (record) => ({
      ...record,
      turn: {
        n: 3,
        pid: 1,
        startedAt: now.toISOString(),
        deadline: '2026-12-19T17:00:00.000Z',
      },
    }));
    expect(limitOf(id, t.env)).toBeNull();
    expect(recordedLimits(t.env, now)).toEqual([]);
  });
});
