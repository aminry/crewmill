import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  analyzeProjectModels,
  buildMultiProjectModelReport,
  classifyWorkKind,
  collectProjectModelData,
  normalizeModel,
  readLandedPrPaths,
  renderModelsReport,
  type MultiProjectModelReport,
} from '../models.ts';
import { modelsCommand, parseWindowBound } from '../models-command.ts';
import { loadProjectFile } from '../project-file.ts';
import type { ProjectFile } from '../project-types.ts';
import { realRunner } from '../runner.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
} from './project-fixture.ts';

function exampleConfig(mutate?: (cfg: ProjectFile) => void): ProjectFile {
  const raw = parse(defaultProjectYaml()) as ProjectFile;
  mutate?.(raw);
  const checkout = projectFixture(testTempDir('models-cfg-'), stringify(raw));
  return loadProjectFile(checkout);
}

function writeJsonl(path: string, rows: unknown[]) {
  writeFileSync(
    path,
    rows.map((row) => JSON.stringify(row)).join('\n') +
      (rows.length ? '\n' : ''),
  );
}

const ev = (
  ts: string,
  by: string,
  subject: string,
  extra: Record<string, unknown> = {},
) => ({ v: 1, ts, by, op: 'set', subject, ...extra });

describe('normalizeModel and parseWindowBound', () => {
  test('strips provider prefix and handles empty values', () => {
    expect(normalizeModel('codex/gpt-6.2-sol')).toBe('gpt-6.2-sol');
    expect(normalizeModel('antigravity/gemini-4-neon')).toBe('gemini-4-neon');
    expect(normalizeModel('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(normalizeModel('')).toBe('unknown');
    expect(normalizeModel(null)).toBe('unknown');
  });

  test('parses calendar days and ISO timestamps and rejects invalid dates', () => {
    expect(parseWindowBound('2026-12-10', 'since')).toEqual({
      iso: '2026-12-10T00:00:00.000Z',
      display: '2026-12-10',
    });
    expect(parseWindowBound('2026-12-10', 'until')).toEqual({
      iso: '2026-12-11T00:00:00.000Z',
      display: '2026-12-10',
    });
    expect(parseWindowBound('2026-12-18T16:00:00Z', 'until')).toEqual({
      iso: '2026-12-18T16:00:00.000Z',
      display: '2026-12-18T16:00:00.000Z',
    });
    expect(parseWindowBound('2026-02-30', 'since')).toBeNull();
    expect(parseWindowBound('2026-02-30T12:00:00Z', 'since')).toBeNull();
    expect(parseWindowBound('2026-12-18T25:00:00Z', 'until')).toBeNull();
    expect(parseWindowBound('not-a-date', 'since')).toBeNull();
  });
});

describe('work kind classification from project.yml', () => {
  test('maps labels and PR changed paths using configured rules in order', () => {
    const config = exampleConfig();
    expect(classifyWorkKind(new Set(['flaky', 'bug']), [], config)).toBe(
      'flaky',
    );
    expect(
      classifyWorkKind(new Set(['bug']), ['.github/workflows/ci.yml'], config),
    ).toBe('bug');
    expect(
      classifyWorkKind(new Set(), ['docs/guide.md', 'README.md'], config),
    ).toBe('docs');
    // Mixed docs + code PR must not match `pathsMatch: all` docs rule.
    expect(
      classifyWorkKind(new Set(), ['docs/guide.md', 'src/app.ts'], config),
    ).toBe('feature');
    expect(
      classifyWorkKind(
        new Set(),
        ['src/styles/button.css', 'src/button.tsx'],
        config,
      ),
    ).toBe('CSS/visual');
    expect(
      classifyWorkKind(new Set(['role:design']), ['src/app.tsx'], config),
    ).toBe('CSS/visual');
    expect(
      classifyWorkKind(new Set(), ['.github/workflows/ci.yml'], config),
    ).toBe('CI/tooling');
    expect(
      classifyWorkKind(new Set(['wave:ci-v2']), ['src/worker.ts'], config),
    ).toBe('CI/tooling');
    expect(
      classifyWorkKind(new Set(['role:backend']), ['src/api.ts'], config),
    ).toBe('feature');
  });

  test('falls back to configured flaky/bug labels and feature when workKinds is omitted', () => {
    const config = exampleConfig((cfg) => {
      delete cfg.workKinds;
    });
    expect(classifyWorkKind(new Set(['flaky']), [], config)).toBe('flaky');
    expect(classifyWorkKind(new Set(['bug']), [], config)).toBe('bug');
    expect(classifyWorkKind(new Set(['docs']), ['docs/guide.md'], config)).toBe(
      'feature',
    );
  });
});

describe('readLandedPrPaths from local git history', () => {
  test('extracts changed paths for single-PR squash commits and skips multi-PR trains', () => {
    const repo = projectFixture(
      testTempDir('models-git-'),
      defaultProjectYaml(),
    );
    mkdirSync(join(repo, 'docs'), { recursive: true });
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'docs/notes.md'), 'hello\n');
    fixtureGit(repo, 'add', 'docs/notes.md');
    fixtureGit(repo, 'commit', '-qm', 'Update docs (#101)');

    writeFileSync(join(repo, 'src/style.css'), 'body {}\n');
    fixtureGit(repo, 'add', 'src/style.css');
    fixtureGit(repo, 'commit', '-qm', 'Train 50: #102, #103 (#104)');

    writeFileSync(join(repo, 'src/theme.css'), 'a {}\n');
    fixtureGit(repo, 'add', 'src/theme.css');
    fixtureGit(repo, 'commit', '-qm', 'Fix button spacing (#105)');

    fixtureGit(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

    const paths = readLandedPrPaths(repo, 'main', realRunner);
    expect(paths.get('101')).toEqual(['docs/notes.md']);
    expect(paths.has('102')).toBe(false);
    expect(paths.has('104')).toBe(false);
    expect(paths.get('105')).toEqual(['src/theme.css']);
  });

  test('passes --no-replace-objects, pinned refs/remotes/origin ref, trailing --, and scrubbed git env', () => {
    const repo = testTempDir('models-git-env-');
    const seen: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
    const prevGitDir = process.env.GIT_DIR;
    const prevGitCfg = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_DIR = '/tmp/should-be-scrubbed';
    process.env.GIT_CONFIG_PARAMETERS = "'core.fsmonitor=false'";
    try {
      const paths = readLandedPrPaths(repo, 'main', (_cmd, args, options) => {
        seen.push({ args, env: options?.env });
        return {
          code: 0,
          stdout: 'COMMIT\tFix thing (#77)\nsrc/app.ts\n',
          stderr: '',
        };
      });
      expect(paths.get('77')).toEqual(['src/app.ts']);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.args).toContain('--no-replace-objects');
      expect(seen[0]!.args.slice(-3)).toEqual([
        '--end-of-options',
        'refs/remotes/origin/main',
        '--',
      ]);
      expect(seen[0]!.env?.GIT_DIR).toBeUndefined();
      expect(seen[0]!.env?.GIT_CONFIG_PARAMETERS).toBeUndefined();
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevGitCfg === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevGitCfg;
    }
  });
});

describe('attribution rules and metrics', () => {
  test('a revival after a daemon restart is no churn of the model; a closure while holding work is (issue 267)', () => {
    const churn = (why: string) => {
      const home = testTempDir('models-restart-');
      writeJsonl(join(home, 'events.jsonl'), [
        ev('2026-12-18T00:00:00Z', 'collector:backlog', 'issue:10', {
          state: 'open',
          fields: { task_role: 'backend', labels: ['role:backend'] },
        }),
        ev('2026-12-18T00:00:00Z', 'collector:recycle', 'agent:backend-a', {
          op: 'note',
          note: 'started aaa11111 for issue 10 (model claude-opus-5-5, mode auto)',
        }),
        ev('2026-12-18T02:00:00Z', 'collector:recycle', 'agent:backend-a', {
          op: 'note',
          note: `recycled aaa11111 to aaa22222: ${why} (mode auto to auto, model claude-opus-5-5 to claude-opus-5-5)`,
        }),
        ev('2026-12-18T04:00:00Z', 'collector:recycle', 'agent:backend-a', {
          op: 'note',
          note: 'archived aaa22222: its task is finished: landed',
        }),
      ]);
      return analyzeProjectModels({
        id: 'shop',
        home,
        config: exampleConfig(),
        now: new Date('2026-12-18T12:00:00Z'),
        prPaths: new Map(),
      }).byModel.find((row) => row.model === 'claude-opus-5-5')!.churnEvents;
    };
    expect(
      churn(
        'closed while holding claim since before the runtime daemon started at 2026-12-18T01:30:00.000Z: revived after a daemon restart',
      ),
    ).toBe(0);
    expect(churn('closed while holding claim: revived from its handover')).toBe(
      1,
    );
  });

  test('revived sessions inherit issues, mixed issues go to model with most hours, in-flight excluded, and churn/hardstops/reviews/escapes attributed accurately', () => {
    const home = testTempDir('models-home-');
    const config = exampleConfig();
    const now = new Date('2026-12-18T12:00:00Z');

    // Sessions:
    // - aaa11111 (gpt-6.2-sol, backend-a): started issue 10 (bug) at 00:00, crashed at 01:00 -> recycled to aaa22222 (gpt-6.2-sol)
    // - aaa22222 (gpt-6.2-sol, backend-a): revived from aaa11111 (inherits issue 10), recycled at 02:00 (closed without activity) to bbb11111 (claude-opus-5-5)
    // - bbb11111 (claude-opus-5-5, backend-a): revived from aaa22222 (2-hop inherit issue 10!), lands PR #500 at 06:00 (4h > gpt's 2h -> opus owns mixed issue 10 AND held at landing!)
    //   Wait: gpt has 2h (1h + 1h) on issue 10 -> handed to other model; opus has 4h -> owns issue 10 and landed it!
    // - ccc11111 (gpt-6.2-sol, frontend-a): started issue 11 (CSS/visual via path) at 00:00, hard stop at 08:00 (8h); resumed by ccc22222 (gpt-6.2-sol) at 08:00, lands PR #501 at 10:00 (2h).
    // - ddd11111 (claude-opus-5-5, platform): started issue 12 (CI/tooling via path) at 10:00, still live at 12:00 (in flight -> excluded from outcome rate!).
    // - eee11111 (claude-opus-5-5, backend-b-2): started issue 13 (docs via label) at 01:00, archived at 03:00, issue closed not_planned (handed: closed-not-completed).
    // - fff11111 (gpt-6.2-sol, platform): started issue 14 (flaky) at 01:00, orphaned with no end & not seen since 01:00 (>4h before 12:00 -> dead, 0 hours, issue left open -> handed: open).
    // - ggg11111 (reviewer, non-builder): must be ignored!
    writeJsonl(join(home, 'events.jsonl'), [
      ...['acme/prior', config.product.repo].map((slug, i) => ({
        ...ev(
          `2026-11-10T01:00:0${i}Z`,
          'collector:repository',
          'collector:repository',
        ),
        op: 'repository',
        fields: { id: 909, slug },
      })),
      // Issues metadata
      ev('2026-12-18T00:00:00Z', 'collector:backlog', 'issue:10', {
        state: 'open',
        fields: {
          task_role: 'backend',
          bug: true,
          labels: ['role:backend', 'bug'],
        },
      }),
      ev('2026-12-18T00:00:00Z', 'collector:backlog', 'issue:11', {
        state: 'open',
        fields: { task_role: 'frontend', labels: ['role:frontend'] },
      }),
      ev('2026-12-18T00:00:00Z', 'collector:backlog', 'issue:12', {
        state: 'open',
        fields: { task_role: 'platform', labels: ['role:platform', 'ci'] },
      }),
      ev('2026-12-18T00:00:00Z', 'collector:backlog', 'issue:13', {
        state: 'open',
        fields: { task_role: 'backend', labels: ['role:backend', 'docs'] },
      }),
      ev('2026-12-18T00:00:00Z', 'collector:backlog', 'issue:14', {
        state: 'open',
        fields: { task_role: 'platform', flaky: true },
      }),
      // Recycle notes
      ev('2026-12-18T00:00:00Z', 'collector:recycle', 'agent:backend-a', {
        op: 'note',
        note: 'started aaa11111 for issue 10 (model codex/gpt-6.2-sol, mode auto)',
      }),
      ev('2026-12-18T01:00:00Z', 'collector:recycle', 'agent:backend-a', {
        op: 'note',
        note: 'recycled aaa11111 to aaa22222: closed while holding claim (mode auto to auto, model codex/gpt-6.2-sol to codex/gpt-6.2-sol)',
      }),
      ev('2026-12-18T02:00:00Z', 'collector:recycle', 'agent:backend-a', {
        op: 'note',
        note: 'recycled aaa22222 to bbb11111: closed without activity (mode auto to auto, model codex/gpt-6.2-sol to claude-opus-5-5)',
      }),
      ev('2026-12-18T06:00:00Z', 'collector:recycle', 'agent:backend-a', {
        op: 'note',
        note: 'archived bbb11111: its task is finished: landed',
      }),
      ev('2026-12-18T00:00:00Z', 'collector:recycle', 'agent:frontend-a', {
        op: 'note',
        note: 'started ccc11111 for issue 11 (model codex/gpt-6.2-sol, mode auto)',
      }),
      ev('2026-12-18T08:00:00Z', 'collector:recycle', 'agent:frontend-a', {
        op: 'note',
        note: 'started ccc22222 for issue 11 (resumed after hard stop of ccc11111) (model codex/gpt-6.2-sol, mode auto)',
      }),
      ev('2026-12-18T10:00:00Z', 'collector:recycle', 'agent:frontend-a', {
        op: 'note',
        note: 'archived ccc22222: its task is finished: landed',
      }),
      ev('2026-12-18T10:00:00Z', 'collector:recycle', 'agent:platform', {
        op: 'note',
        note: 'started ddd11111 for issue 12 (model claude-opus-5-5, mode auto)',
      }),
      ev('2026-12-18T01:00:00Z', 'collector:recycle', 'agent:backend-b-2', {
        op: 'note',
        note: 'started eee11111 for issue 13 (second session: waiting) (model claude-opus-5-5, mode auto)',
      }),
      ev('2026-12-18T03:00:00Z', 'collector:recycle', 'agent:backend-b-2', {
        op: 'note',
        note: 'archived eee11111: closed not planned',
      }),
      ev('2026-12-18T01:00:00Z', 'collector:recycle', 'agent:platform', {
        op: 'note',
        note: 'started fff11111 for issue 14 (model codex/gpt-6.2-sol, mode auto)',
      }),
      // Non-builder role must be excluded.
      ev('2026-12-18T01:00:00Z', 'collector:recycle', 'agent:reviewer', {
        op: 'note',
        note: 'started ggg11111 for issue 10 (model claude-opus-5-5, mode auto)',
      }),
      // PRs and landings
      ev('2026-12-18T01:30:00Z', 'collector:github', 'pr:500', {
        state: 'review',
        fields: { owner: 'aaa22222-0000-0000-0000-000000000000', closes: [10] },
      }),
      ev('2026-12-18T05:00:00Z', 'collector:github', 'pr:500', {
        state: 'review',
        fields: { owner: 'bbb11111-0000-0000-0000-000000000000', closes: [10] },
      }),
      ev('2026-12-18T05:50:00Z', 'collector:history', 'pr:500', {
        state: 'landed',
        fields: { merged: true, landed_at: '2026-12-18T05:50:00Z' },
      }),
      ev('2026-12-18T09:00:00Z', 'collector:github', 'pr:501', {
        state: 'review',
        fields: {
          owner: 'ccc22222-0000-0000-0000-000000000000',
          fixedIssues: [11],
        },
      }),
      ev('2026-12-18T09:50:00Z', 'collector:history', 'pr:501', {
        state: 'landed',
        fields: { merged: true, landed_at: '2026-12-18T09:50:00Z' },
      }),
      // Issue 13 closed not completed
      ev('2026-12-18T03:00:00Z', 'collector:backlog', 'issue:13', {
        state: 'closed',
        fields: {
          issue_closed_as: null,
          issue_closed_at: '2026-12-18T03:00:00Z',
        },
      }),
      // Escapes: PR #500 (opus) caused 2 issues; PR #501 had an escape later cleared; PR #999 outside window ignored.
      ev('2026-12-18T11:00:00Z', 'collector:escapes', 'pr:500', {
        fields: { escape_issues: [901, 902] },
      }),
      ev('2026-12-18T10:30:00Z', 'collector:escapes', 'pr:501', {
        fields: { escape_issues: [903] },
      }),
      ev('2026-12-18T11:00:00Z', 'collector:escapes', 'pr:501', {
        fields: { escape_issues: [] },
      }),
      ev('2026-12-18T11:00:00Z', 'collector:escapes', 'pr:999', {
        fields: { escape_issues: [904] },
      }),
    ]);

    // task-costs.json: hardStop on ccc11111 (deduped with recycle note!), token fallback on eee11111.
    writeFileSync(
      join(home, 'task-costs.json'),
      JSON.stringify({
        finished: {
          'bbb11111-0000-0000-0000-000000000000': {
            slot: 'backend-a',
            issue: '10',
            model: 'claude-opus-5-5',
            cost: 12,
            elapsedMs: 4 * 3_600_000,
            at: '2026-12-18T06:00:00Z',
          },
          'eee11111-0000-0000-0000-000000000000': {
            slot: 'backend-b-2',
            issue: '13',
            model: 'claude-opus-5-5',
            cost: null,
            elapsedMs: 2 * 3_600_000,
            // 1M uncached input ($4) + 1M cached ($0.20) + 0.1M output ($2) = $6.20
            tokens: { input: 2_000_000, cached: 1_000_000, output: 100_000 },
            at: '2026-12-18T03:00:00Z',
          },
        },
        hardStops: {
          'ccc11111-0000-0000-0000-000000000000': {
            slot: 'frontend-a',
            issue: '11',
            startedAt: '2026-12-18T00:00:00Z',
            archivedAt: '2026-12-18T08:00:00Z',
          },
        },
      }),
    );

    // cost-snapshots.jsonl: list-price tokens for gpt sessions & live opus session (overrides task-costs where present).
    writeJsonl(join(home, 'cost-snapshots.jsonl'), [
      {
        ts: '2026-12-18T11:00:00Z',
        agents: {},
        tokenDays: ['2026-12-18'],
        tokens: {
          'aaa11111-0000-0000-0000-000000000000': {
            days: { '2026-12-18': { dollars: 3 } },
          },
          'aaa22222-0000-0000-0000-000000000000': {
            days: { '2026-12-18': { dollars: 2 } },
          },
          'ccc11111-0000-0000-0000-000000000000': {
            days: { '2026-12-18': { dollars: 10 } },
          },
          'ccc22222-0000-0000-0000-000000000000': {
            days: { '2026-12-18': { dollars: 5 } },
          },
          'ddd11111-0000-0000-0000-000000000000': {
            days: { '2026-12-18': { dollars: 1.8 } },
          },
        },
      },
    ]);

    // The earlier single archive file, a month file and review-sessions.json
    // (deduped by id; proofPlan excluded; other repo excluded).
    writeJsonl(join(home, 'review-sessions-archive-2026-12.jsonl'), [
      {
        id: 'rev-2',
        repo: 'acme/prior',
        number: 500,
        reviewer: 'g5',
        proofPlan: false,
        status: 'finished',
        verdict: { word: 'APPROVE' },
        archivedAt: '2026-12-18T12:00:00.000Z',
      },
    ]);
    writeJsonl(join(home, 'review-sessions-archive.jsonl'), [
      {
        id: 'rev-1',
        repo: 'acme/shop',
        number: 500,
        reviewer: 'g5',
        proofPlan: false,
        status: 'finished',
        verdict: { word: 'CHANGES' },
      },
      {
        id: 'rev-proof',
        repo: 'acme/shop',
        number: 500,
        reviewer: 'g5',
        proofPlan: true,
        status: 'finished',
        verdict: { word: 'CHANGES' },
      },
      {
        id: 'rev-other-repo',
        repo: 'acme/crewmill',
        number: 500,
        reviewer: 'g5',
        proofPlan: false,
        status: 'finished',
        verdict: { word: 'CHANGES' },
      },
    ]);
    writeFileSync(
      join(home, 'review-sessions.json'),
      JSON.stringify([
        // Duplicate id rev-1 should not be double-counted.
        {
          id: 'rev-1',
          repo: 'acme/shop',
          number: 500,
          reviewer: 'g5',
          proofPlan: false,
          status: 'finished',
          verdict: { word: 'CHANGES' },
        },
        {
          id: 'rev-3',
          repo: 'acme/shop',
          number: 501,
          reviewer: 'g5',
          proofPlan: false,
          status: 'finished',
          verdict: { word: 'APPROVE' },
        },
      ]),
    );

    const prPaths = new Map<string, string[]>([
      ['500', ['src/api.ts']],
      ['501', ['src/ui/card.css']],
    ]);

    const report = analyzeProjectModels({
      id: 'shop',
      home,
      config,
      now,
      prPaths,
    });

    expect(report.totals).toEqual({
      sessions: 8,
      issues: 5,
      mixedIssues: 1,
      landedIssues: 2,
    });

    const gpt = report.byModel.find((r) => r.model === 'gpt-6.2-sol')!;
    const opus = report.byModel.find((r) => r.model === 'claude-opus-5-5')!;

    // gpt: 5 sessions (aaa11111 1h $3, aaa22222 1h $2, ccc11111 8h $10, ccc22222 2h $5, fff11111 0h unpriced)
    // issues: 10 (handed -> other-model), 11 (landed, owned), 14 (handed -> open, owned)
    expect(gpt.sessions).toBe(5);
    expect(gpt.issues).toBe(3);
    expect(gpt.ownedIssues).toBe(2);
    expect(gpt.landed).toBe(1);
    expect(gpt.handed).toBe(2);
    expect(gpt.handedBreakdown).toEqual({
      otherModel: 1,
      closedNotCompleted: 0,
      open: 1,
    });
    expect(gpt.inFlight).toBe(0);
    expect(gpt.outcomeRate).toBeCloseTo(1 / 3);
    expect(gpt.builderDollars).toBeCloseTo(20);
    expect(gpt.costPerLanded).toBeCloseTo(20); // All $20 over 1 landed issue
    expect(gpt.totalSessionHours).toBeCloseTo(12); // 1 + 1 + 8 + 2 + 0 (dead session is 0h!)
    expect(gpt.medianSessionHours).toBeCloseTo(1); // median of [0, 1, 1, 2, 8]
    expect(gpt.prsReviewed).toBe(1); // PR #501 (PR #500 goes to opus: 4h > 1h)
    expect(gpt.medianG5Rounds).toBe(1);
    expect(gpt.meanG5Rounds).toBe(1);
    expect(gpt.g5ChangesShare).toBe(0);
    expect(gpt.escapedPrs).toBe(0); // PR #501's escape was cleared
    expect(gpt.churnEvents).toBe(2); // crash on aaa11111 + idleclose on aaa22222
    expect(gpt.churnPer10h).toBeCloseTo((10 * 2) / 12);
    expect(gpt.hardStops).toBe(1); // ccc11111 counted once despite appearing in both recycle note and task-costs

    // opus: 3 sessions (bbb11111 4h $12, ddd11111 2h $1.80 live, eee11111 2h $6.20 token fallback)
    // issues: 10 (landed, owned 4h > 2h), 12 (inFlight, owned), 13 (handed closed-not-completed, owned)
    expect(opus.sessions).toBe(3);
    expect(opus.issues).toBe(3);
    expect(opus.ownedIssues).toBe(3);
    expect(opus.landed).toBe(1);
    expect(opus.handed).toBe(1);
    expect(opus.handedBreakdown).toEqual({
      otherModel: 0,
      closedNotCompleted: 1,
      open: 0,
    });
    expect(opus.inFlight).toBe(1);
    expect(opus.outcomeRate).toBeCloseTo(0.5); // 1 / (1 + 1), in-flight excluded
    expect(opus.builderDollars).toBeCloseTo(20); // 12 + 1.80 + 6.20
    expect(opus.costPerLanded).toBeCloseTo(20);
    expect(opus.totalSessionHours).toBeCloseTo(8);
    expect(opus.medianSessionHours).toBeCloseTo(2);
    expect(opus.prsReviewed).toBe(1); // PR #500
    expect(opus.medianG5Rounds).toBe(2); // CHANGES + APPROVE (proofPlan excluded, dup id excluded)
    expect(opus.meanG5Rounds).toBe(2);
    expect(opus.g5ChangesShare).toBe(1);
    expect(opus.escapedPrs).toBe(1);
    expect(opus.escapeIssues).toBe(2); // #901, #902

    // Check work kinds derived from labels and PR changed paths.
    const gptCss = report.byModelKind.find(
      (r) => r.model === 'gpt-6.2-sol' && r.kind === 'CSS/visual',
    );
    expect(gptCss?.landed).toBe(1);
    expect(gptCss?.prsReviewed).toBe(1);
    const gptFlaky = report.byModelKind.find(
      (r) => r.model === 'gpt-6.2-sol' && r.kind === 'flaky',
    );
    expect(gptFlaky?.handed).toBe(1);
    const opusBug = report.byModelKind.find(
      (r) => r.model === 'claude-opus-5-5' && r.kind === 'bug',
    );
    expect(opusBug?.landed).toBe(1);
    expect(opusBug?.escapedPrs).toBe(1);
    const opusCi = report.byModelKind.find(
      (r) => r.model === 'claude-opus-5-5' && r.kind === 'CI/tooling',
    );
    expect(opusCi?.inFlight).toBe(1);
    const opusDocs = report.byModelKind.find(
      (r) => r.model === 'claude-opus-5-5' && r.kind === 'docs',
    );
    expect(opusDocs?.handed).toBe(1);
  });

  test('separates kind:left archives from 8h hard stops, uses standard rates for cumulative token fallback, parses issue: refs, ignores unpriced $0 snapshot days, and skips non-object event lines', () => {
    const home = testTempDir('models-regressions-');
    const config = exampleConfig();
    const now = new Date('2026-12-18T12:00:00Z');

    writeFileSync(
      join(home, 'events.jsonl'),
      [
        'null',
        '123',
        '[]',
        JSON.stringify({
          v: 1,
          ts: '2026-12-18T00:00:00Z',
          by: 'x',
          subject: 'issue:20',
          fields: 42,
        }),
        // Issue 20: linked to PR #600 ONLY via `fields.refs: ['issue:20', 'task:2a-OPS-05']` (no closes/fixedIssues/branch).
        JSON.stringify(
          ev('2026-12-18T00:00:00Z', 'collector:backlog', 'issue:20', {
            state: 'open',
            fields: { task_role: 'platform' },
          }),
        ),
        // Session a1111111 (claude-opus-5-5): archived as left-behind (kind: 'left') AND resumed -> must count once as churn, 0 hard stops.
        JSON.stringify(
          ev('2026-12-18T00:00:00Z', 'collector:recycle', 'agent:platform', {
            op: 'note',
            note: 'started a1111111 for issue 20 (model claude-opus-5-5, mode auto)',
          }),
        ),
        JSON.stringify(
          ev('2026-12-18T02:00:00Z', 'collector:recycle', 'agent:platform', {
            op: 'note',
            note: 'started a2222222 for issue 20 (resumed after left-behind archive of a1111111) (model claude-opus-5-5, mode auto)',
          }),
        ),
        // Session a3333333 (claude-opus-5-5): unresumed left-behind (kind: 'left' in task-costs.json only) -> must count as churn, 0 hard stops.
        JSON.stringify(
          ev('2026-12-18T03:00:00Z', 'collector:recycle', 'agent:platform', {
            op: 'note',
            note: 'started a3333333 for issue 20 (model claude-opus-5-5, mode auto)',
          }),
        ),
        // Session b1111111 (gpt-6.2-sol): >272k cumulative tokens with unpriced $0 snapshot day -> must fall back to standard rate card (not 2x long-context tier, not $0).
        JSON.stringify(
          ev('2026-12-18T04:00:00Z', 'collector:recycle', 'agent:platform', {
            op: 'note',
            note: 'started b1111111 for issue 20 (model codex/gpt-6.2-sol, mode auto)',
          }),
        ),
        JSON.stringify(
          ev('2026-12-18T06:00:00Z', 'collector:recycle', 'agent:platform', {
            op: 'note',
            note: 'archived b1111111: its task is finished',
          }),
        ),
        // Session b2222222 (gpt-6.2-sol): only has an unpriced $0 snapshot day and no task-costs fallback -> must remain unpriced, not $0.
        JSON.stringify(
          ev('2026-12-18T06:00:00Z', 'collector:recycle', 'agent:platform', {
            op: 'note',
            note: 'started b2222222 for issue 21 (model codex/gpt-6.2-sol, mode auto)',
          }),
        ),
        JSON.stringify(
          ev('2026-12-18T07:00:00Z', 'collector:recycle', 'agent:platform', {
            op: 'note',
            note: 'archived b2222222: stopped',
          }),
        ),
        JSON.stringify(
          ev('2026-12-18T05:30:00Z', 'collector:github', 'pr:600', {
            state: 'review',
            fields: {
              owner: 'b1111111-0000-0000-0000-000000000000',
              refs: ['issue:20', 'task:2a-OPS-05'],
            },
          }),
        ),
        JSON.stringify(
          ev('2026-12-18T05:50:00Z', 'collector:backlog', 'issue:20', {
            state: 'closed',
            fields: {
              issue_closed_as: 'completed',
              issue_closed_at: '2026-12-18T05:50:00Z',
            },
          }),
        ),
      ].join('\n') + '\n',
    );

    writeFileSync(
      join(home, 'task-costs.json'),
      JSON.stringify({
        finished: {
          'b1111111-0000-0000-0000-000000000000': {
            slot: 'platform',
            issue: '20',
            model: 'gpt-6.2-sol',
            cost: null,
            elapsedMs: 2 * 3_600_000,
            // Cumulative 1.1M input (0.1M uncached * $2 + 1M cached * $0.10) + 0.1M output * $10 = $1.30 on standard card (NOT $2.10 on long-context card).
            tokens: { input: 1_100_000, cached: 1_000_000, output: 100_000 },
            at: '2026-12-18T06:00:00Z',
          },
        },
        hardStops: {
          'a1111111-0000-0000-0000-000000000000': {
            slot: 'platform',
            issue: '20',
            startedAt: '2026-12-18T00:00:00Z',
            archivedAt: '2026-12-18T01:30:00Z',
            kind: 'left',
          },
          'a3333333-0000-0000-0000-000000000000': {
            slot: 'platform',
            issue: '20',
            startedAt: '2026-12-18T03:00:00Z',
            archivedAt: '2026-12-18T04:00:00Z',
            kind: 'left',
          },
        },
      }),
    );

    writeJsonl(join(home, 'cost-snapshots.jsonl'), [
      {
        ts: '2026-12-18T08:00:00Z',
        agents: {},
        tokenDays: ['2026-12-18'],
        tokens: {
          'b1111111-0000-0000-0000-000000000000': {
            days: { '2026-12-18': { dollars: 0, unpriced: 5 } },
          },
          'b2222222-0000-0000-0000-000000000000': {
            days: { '2026-12-18': { dollars: 0, unpriced: 3 } },
          },
        },
      },
    ]);

    writeFileSync(
      join(home, 'review-sessions.json'),
      JSON.stringify([
        {
          id: 'rev-600',
          repo: 'acme/shop',
          number: 600,
          reviewer: 'g5',
          proofPlan: false,
          status: 'finished',
          verdict: { word: 'APPROVE' },
        },
      ]),
    );

    const report = analyzeProjectModels({
      id: 'shop',
      home,
      config,
      now,
      prPaths: new Map([['600', ['.github/workflows/ci.yml']]]),
    });

    const opus = report.byModel.find((r) => r.model === 'claude-opus-5-5')!;
    expect(opus.hardStops).toBe(0);
    // a1111111 deduped across recycle note + task-costs kind:'left' -> 1; a3333333 unresumed kind:'left' -> 1 => total 2 churn events.
    expect(opus.churnEvents).toBe(2);

    const gpt = report.byModel.find((r) => r.model === 'gpt-6.2-sol')!;
    // Unpriced $0 snapshot day ignored -> b1111111 falls back to standard rate card ($1.30), b2222222 stays unpriced.
    expect(gpt.pricedSessions).toBe(1);
    expect(gpt.builderDollars).toBeCloseTo(1.3);
    expect(gpt.costPerLanded).toBeCloseTo(1.3);

    // Ref-linked PR #600 (`refs: ['issue:20', 'task:2a-OPS-05']`) classifies issue 20 as CI/tooling via `.github/workflows/ci.yml`
    // and maps PR #600's review to `platform` + `CI/tooling`.
    const gptCi = report.byModelKind.find(
      (r) => r.model === 'gpt-6.2-sol' && r.kind === 'CI/tooling',
    );
    expect(gptCi?.landed).toBe(1);
    expect(gptCi?.prsReviewed).toBe(1);
    const gptPlatform = report.byModelRole.find(
      (r) => r.model === 'gpt-6.2-sol' && r.role === 'platform',
    );
    expect(gptPlatform?.prsReviewed).toBe(1);
  });
});

describe('crewmill models command (multi-project and single-project)', () => {
  function seedProject(
    home: string,
    repo: string,
    team: string,
    hoursList: number[],
  ) {
    mkdirSync(home, { recursive: true });
    const checkout = projectFixture(
      join(home, 'product'),
      stringify({
        ...(parse(defaultProjectYaml()) as ProjectFile),
        product: {
          ...(parse(defaultProjectYaml()) as ProjectFile).product,
          repo,
          owner: repo.split('/')[0]!,
          name: team,
        },
        project: {
          ...(parse(defaultProjectYaml()) as ProjectFile).project,
          team,
        },
      }),
    );
    const events: unknown[] = [];
    const finished: Record<string, unknown> = {};
    hoursList.forEach((h, idx) => {
      const sid = `aa00000${idx + 1}`;
      const issue = String(100 + idx);
      const start = `2026-12-15T0${idx}:00:00Z`;
      const end = new Date(Date.parse(start) + h * 3_600_000).toISOString();
      events.push(
        ev(start, 'collector:backlog', `issue:${issue}`, {
          state: 'open',
          fields: { task_role: 'backend' },
        }),
        ev(start, 'collector:recycle', 'agent:backend-a', {
          op: 'note',
          note: `started ${sid} for issue ${issue} (model claude-opus-5-5, mode auto)`,
        }),
        ev(end, 'collector:recycle', 'agent:backend-a', {
          op: 'note',
          note: `archived ${sid}: its task is finished`,
        }),
        ev(end, 'collector:backlog', `issue:${issue}`, {
          state: 'closed',
          fields: { issue_closed_as: 'completed', issue_closed_at: end },
        }),
      );
      finished[`${sid}-0000-0000-0000-000000000000`] = {
        slot: 'backend-a',
        issue,
        model: 'claude-opus-5-5',
        cost: 5,
        elapsedMs: h * 3_600_000,
        at: end,
      };
    });
    writeJsonl(join(home, 'events.jsonl'), events);
    writeFileSync(
      join(home, 'task-costs.json'),
      JSON.stringify({ finished, hardStops: {} }),
    );
    return checkout;
  }

  test('aggregates multiple projects with pooled medians, supports --project, --since, --until, --json', () => {
    const root = testTempDir('models-multi-');
    // Project A has session hours [1, 1, 9] (median 1); Project B has [5] (median 5).
    // Pooled across both: [1, 1, 5, 9] -> true pooled median is (1 + 5) / 2 = 3!
    seedProject(root, 'acme/alpha', 'alpha', [1, 1, 9]);
    seedProject(join(root, 'projects/beta'), 'acme/beta', 'beta', [5]);
    writeFileSync(
      join(root, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          { id: 'alpha', repo: 'acme/alpha', home: '.', enabled: true },
          {
            id: 'beta',
            repo: 'acme/beta',
            home: 'projects/beta',
            enabled: true,
          },
        ],
      }),
    );

    const runCli = (args: string[]) => {
      let stdout = '';
      const stderr: string[] = [];
      const code = modelsCommand(args, {
        root,
        env: {},
        now: () => new Date('2026-12-18T00:00:00Z'),
        run: realRunner,
        out: (text) => {
          stdout += text;
        },
        err: (line) => {
          stderr.push(line);
        },
        loadConfig: (checkout) => loadProjectFile(checkout),
      });
      return { code, stdout, stderr };
    };

    const allJson = runCli(['--json']);
    expect(allJson.code).toBe(0);
    const parsed = JSON.parse(allJson.stdout) as MultiProjectModelReport;
    expect(parsed.projects.map((p) => p.id)).toEqual(['alpha', 'beta']);
    expect(parsed.projects[0]!.byModel[0]!.medianSessionHours).toBe(1);
    expect(parsed.projects[1]!.byModel[0]!.medianSessionHours).toBe(5);
    expect(parsed.total.byModel[0]!.medianSessionHours).toBe(3);
    expect(parsed.total.byModel[0]!.sessions).toBe(4);
    expect(parsed.total.byModel[0]!.costPerLanded).toBe(5);

    const allMd = runCli([]);
    expect(allMd.code).toBe(0);
    expect(allMd.stdout).toContain('## Total (all projects)');
    expect(allMd.stdout).toContain('## alpha (acme/alpha)');
    expect(allMd.stdout).toContain('## beta (acme/beta)');

    const one = runCli(['--project', 'beta', '--since', '2026-12-15']);
    expect(one.code).toBe(0);
    expect(one.stdout).not.toContain('## Total (all projects)');
    expect(one.stdout).toContain('## beta (acme/beta)');

    const emptyWindow = runCli(['--since', '2026-12-16']);
    expect(emptyWindow.code).toBe(0);
    expect(emptyWindow.stdout).toContain(
      'No builder sessions recorded in this window.',
    );

    expect(runCli(['--project', 'missing']).code).toBe(2);
    expect(
      runCli(['--since', '2026-12-18', '--until', '2026-12-15']).code,
    ).toBe(2);
    expect(runCli(['--unknown']).code).toBe(2);
  });

  test('works in a single-project installation without projects.json and rejects --project', () => {
    const root = testTempDir('models-single-');
    const checkout = seedProject(root, 'acme/solo', 'solo', [2]);
    let stdout = '';
    const stderr: string[] = [];
    const code = modelsCommand([], {
      root,
      env: { FACTORY_PRODUCT_DIR: checkout },
      now: () => new Date('2026-12-18T00:00:00Z'),
      run: realRunner,
      out: (text) => {
        stdout += text;
      },
      err: (line) => {
        stderr.push(line);
      },
      loadConfig: (dir) => loadProjectFile(dir),
    });
    expect(code).toBe(0);
    expect(stdout).toContain('## solo (acme/solo)');
    expect(stdout).not.toContain('## Total (all projects)');

    const bad = modelsCommand(['--project', 'solo'], {
      root,
      env: { FACTORY_PRODUCT_DIR: checkout },
      now: () => new Date('2026-12-18T00:00:00Z'),
      run: realRunner,
      out: () => {},
      err: (line) => {
        stderr.push(line);
      },
      loadConfig: (dir) => loadProjectFile(dir),
    });
    expect(bad).toBe(2);
    expect(stderr.join('\n')).toContain('serves one project');
  });

  test('reused issue and pull numbers have independent owners, landings and review outcomes', () => {
    const home = testTempDir('model-moves-');
    const config = exampleConfig();
    const first = '2026-12-01T01:00:00Z';
    const next = '2026-12-02T01:00:00Z';
    const period = (ts: string, id: string, model: string, word: string) => [
      ev(ts, 'collector:recycle', 'agent:platform', {
        op: 'note',
        note:
          'started ' + id + ' for issue 12 (model ' + model + ', mode auto)',
      }),
      ev(ts, 'collector:backlog', 'issue:12', { state: 'open' }),
      ev(ts, 'collector:github', 'pr:7', {
        fields: { owner: id, closes: [12], g5Head: 'abc', g5Verdict: word },
      }),
      ev(ts, 'collector:history', 'pr:7', {
        state: 'landed',
        fields: { landed_at: ts },
      }),
      ev(ts, 'collector:recycle', 'agent:platform', {
        op: 'note',
        note: 'archived ' + id + ': its task is finished: landed',
      }),
    ];
    writeJsonl(join(home, 'events.jsonl'), [
      ...period(first, 'aaa11111', 'former', 'CHANGES'),
      ev(first, 'collector:repository', 'collector:repository', {
        op: 'repository',
        fields: { id: 26, slug: 'example/new', cut: first },
      }),
      ...period(next, 'bbb22222', 'later', 'APPROVE'),
    ]);
    const data = collectProjectModelData({ home, id: 'example', config });
    expect(data.totalIssues).toBe(2);
    expect(
      data.reviews.map((review) => [review.model, review.hasChanges]),
    ).toEqual([
      ['former', true],
      ['later', false],
    ]);
    expect(data.landedIssues).toBe(2);
    expect(
      data.outcomes.map((row) => [row.issue, row.model, row.outcome]),
    ).toEqual([
      ['12', 'former', 'landed'],
      ['12', 'later', 'landed'],
    ]);
  });
  test('renderModelsReport renders multi-project report cleanly', () => {
    const home = testTempDir('models-render-');
    const config = exampleConfig();
    const d1 = collectProjectModelData({ id: 'a', home, config });
    const d2 = collectProjectModelData({ id: 'b', home, config });
    const text = renderModelsReport(
      buildMultiProjectModelReport([d1, d2], {
        since: '2026-12-10',
        until: null,
        generatedAt: '2026-12-18T12:00:00Z',
      }),
    );
    expect(text).toContain('# Builder model outcomes');
    expect(text).toContain('Window: 2026-12-10 to 2026-12-18T12:00:00Z (UTC).');
    expect(text).toContain('## Total (all projects)');
  });
});

describe('the token fallback across a price change', () => {
  test('prices a session’s token totals on the UTC day it ended', () => {
    const home = testTempDir('models-dated-');
    const sessions = [
      // Gemini 3.6 Flash, wholly on 2026-12-31.
      [
        'c1111111',
        'gemini-3.6-flash',
        '2026-12-31T20:00:00Z',
        '2026-12-31T23:30:00Z',
      ],
      // Gemini 3.8 Flash, started on 2026-12-31 and ended on 2027-01-01.
      [
        'c2222222',
        'gemini-3.8-flash',
        '2026-12-31T22:00:00Z',
        '2027-01-01T00:30:00Z',
      ],
    ] as const;
    writeJsonl(
      join(home, 'events.jsonl'),
      sessions.flatMap(([sid, model, start, end], index) => [
        ev(start, 'collector:recycle', 'agent:platform', {
          op: 'note',
          note: `started ${sid} for issue ${String(30 + index)} (model ${model}, mode auto)`,
        }),
        ev(end, 'collector:recycle', 'agent:platform', {
          op: 'note',
          note: `archived ${sid}: its task is finished`,
        }),
      ]),
    );
    writeFileSync(
      join(home, 'task-costs.json'),
      JSON.stringify({
        finished: Object.fromEntries(
          sessions.map(([sid, model, start, end], index) => [
            `${sid}-0000-0000-0000-000000000000`,
            {
              slot: 'platform',
              issue: String(30 + index),
              model,
              cost: null,
              elapsedMs: Date.parse(end) - Date.parse(start),
              // 1M uncached input, 1M cached and 1M output.
              tokens: {
                input: 2_000_000,
                cached: 1_000_000,
                output: 1_000_000,
              },
              at: end,
            },
          ]),
        ),
      }),
    );
    const report = analyzeProjectModels({
      id: 'shop',
      home,
      config: exampleConfig(),
      now: new Date('2027-01-02T00:00:00Z'),
      prPaths: new Map(),
    });
    const dollars = (model: string) =>
      report.byModel.find((row) => row.model === model)?.builderDollars;
    // $0.75 in, $0.075 cached and $3.75 out per million through 2026-12-31,
    // and twice that from 2027-01-01.
    expect(dollars('gemini-3.6-flash')).toBeCloseTo(0.75 + 0.075 + 3.75, 6);
    expect(dollars('gemini-3.8-flash')).toBeCloseTo(1.5 + 0.15 + 7.5, 6);
  });
});
