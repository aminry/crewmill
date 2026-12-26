import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { printable } from '../../printable.ts';
import { esc } from '../src/render.ts';
import {
  planCommand,
  readSetupPlan,
  readingOf,
  SetupPlans,
  type PlanRunResult,
  type SetupStatus,
} from '../src/setup-plan.ts';
import { renderSetupPage, renderSetupView } from '../src/setup-render.ts';
import { expectPlanSchema } from '../../test/setup-plan-schema.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';
import {
  BIDI_LABEL,
  ESCAPED_LABEL,
  MARKUP_NAME,
  SCRIPT_LABEL,
  SETUP_PLAN,
} from './fixtures/setup-plan.ts';

const NOW = Date.parse('2026-12-26T09:00:00Z');
const clock = { now: NOW, timeZone: 'America/Los_Angeles' };
const planText = () => JSON.stringify(SETUP_PLAN, null, 2);
const ok = (stdout = planText()): PlanRunResult => ({
  code: 0,
  stdout,
  stderr: '',
});

/** How the page shows one line of plan text. */
const asText = (value: string) => esc(printable(value));

function statusOf(result: PlanRunResult, at = NOW - 5 * 60_000): SetupStatus {
  return { repo: 'example/shop', running: null, last: readingOf(result, at) };
}

/** Every string the page must show: titles, lines, questions and previews. */
function shownStrings() {
  const strings: string[] = [];
  for (const step of SETUP_PLAN.steps) {
    strings.push(step.title, step.id, ...step.detected.lines);
    for (const question of step.questions) {
      strings.push(question.prompt, question.id);
      if (question.reason) strings.push(question.reason);
      for (const option of question.options ?? [])
        strings.push(option.value, option.label);
      if (typeof question.suggestion === 'string')
        strings.push(question.suggestion);
    }
    for (const preview of step.previews ?? [])
      strings.push(preview.heading, ...preview.detail);
  }
  return strings;
}

describe('the setup plan fixture', () => {
  test('follows the plan schema, so the page is tested on a real plan shape', () => {
    expectPlanSchema(JSON.parse(planText()));
    expect(readSetupPlan(planText()).steps).toHaveLength(3);
  });
});

describe('reading a plan', () => {
  test('drops the steps’ facts, which the page never shows', () => {
    const plan = readSetupPlan(planText());
    expect(plan.steps.every((step) => !('facts' in step.detected))).toBe(true);
  });

  test('refuses output that is not JSON', () => {
    expect(() => readSetupPlan('setup: something went wrong')).toThrow(
      /printed no plan/,
    );
  });

  test('refuses another version by name', () => {
    expect(() =>
      readSetupPlan(JSON.stringify({ ...SETUP_PLAN, version: 2 })),
    ).toThrow('it printed a plan of version 2, and this page reads version 1');
  });

  test('refuses a plan that does not follow the schema, whole', () => {
    const broken = JSON.parse(planText());
    broken.steps[1].id = 'Not An Id';
    delete broken.steps[2].previews;
    expect(() => readSetupPlan(JSON.stringify(broken))).toThrow(
      /does not follow plan\.schema\.json: \/steps\/1\/id must match pattern/,
    );
  });

  test('a failed run says why, from the last lines of its standard error', () => {
    const reading = readingOf(
      {
        code: 2,
        stdout: '',
        stderr:
          'progress line\nsetup: the project file does not load\n  at line 3\n',
      },
      NOW,
    );
    expect(reading).toEqual({
      ok: false,
      at: NOW,
      error:
        'it exited with status 2:\nprogress line\nsetup: the project file does not load\n  at line 3',
    });
  });
});

describe('the setup view', () => {
  const html = renderSetupView(statusOf(ok()), clock);

  test('renders every step, detection line, question and change preview', () => {
    for (const value of shownStrings()) expect(html).toContain(asText(value));
    expect(html.match(/class="sheet setup-step"/g)).toHaveLength(3);
    // The waiting step says so instead of listing changes.
    expect(html).toContain('Waiting on the open questions above.');
    expect(html).toContain('Nothing to change.');
    // The answered list question shows its answer and its suggestion as data.
    expect(html).toContain(asText('["type:task","blocked"]'));
    // The secret has no suggestion and says where it is answered.
    expect(html).toContain('answered only at a hidden prompt');
    // The approval step names its digest and that a session needs a yes.
    expect(html).toContain('0123456789abcdef');
    expect(html).toContain('only with the owner’s recorded yes');
  });

  test('a passkey-only step says a session never makes its changes', () => {
    const plan = structuredClone(SETUP_PLAN);
    const step = plan.steps.find((one) => one.id === 'github-settings')!;
    // As the dashboard reads it: the owner's plan, where no step is required.
    step.approval = {
      ...step.approval!,
      required: false,
      passkey: 'writes a repository ruleset',
    };
    expectPlanSchema(plan);
    const view = renderSetupView(statusOf(ok(JSON.stringify(plan))), clock);
    expect(view).toContain(
      'it writes a repository ruleset, so a session never makes these changes; only the owner’s passkey or their own shell does.',
    );
    expect(view).not.toContain('only with the owner’s recorded yes');
  });

  test('shows the plan’s age and who it was read as', () => {
    expect(html).toContain(
      `as the owner, as of <time datetime="${new Date(NOW - 5 * 60_000).toISOString()}" data-rel="ago">5 min ago</time>`,
    );
  });

  test('shows markup and escape sequences from the plan as literal text', () => {
    // No element from the plan's strings reaches the page.
    expect(html).not.toMatch(/<img|<script|<\/pre><script/i);
    expect(html).not.toContain('onerror="');
    expect(html).toContain(
      '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;.yml',
    );
    expect(html).toContain('&lt;/pre&gt;&lt;script&gt;alert(2)&lt;/script&gt;');
    // Terminal and layout controls are shown as escapes, never sent raw.
    expect(html).toContain(
      'shop \\u001b[31mred\\u001b[0m and \\u009b2J cleared',
    );
    expect(html).toContain('main\\u202eselif\\u202c branch');
    // No control character but newline, and no bidirectional control.
    expect(html.replace(/\n/g, '')).not.toMatch(
      /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u,
    );
    for (const label of [MARKUP_NAME, SCRIPT_LABEL, ESCAPED_LABEL, BIDI_LABEL])
      expect(html).not.toContain(label);
  });

  test('a plan that fails to load shows the error and no steps', () => {
    const failed = renderSetupView(
      {
        repo: 'example/shop',
        running: null,
        last: readingOf(
          {
            code: 1,
            stdout: '',
            stderr: `setup: cannot read ${MARKUP_NAME}\n`,
          },
          NOW - 60_000,
        ),
      },
      clock,
    );
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('failed, as of <time');
    expect(failed).toContain(`setup: cannot read ${asText(MARKUP_NAME)}`);
    expect(failed).not.toContain('setup-step');
    for (const step of SETUP_PLAN.steps)
      expect(failed).not.toContain(asText(step.title));
  });

  test('before the first read, says so; while reading, says since when', () => {
    expect(
      renderSetupView(
        { repo: 'example/shop', running: null, last: null },
        clock,
      ),
    ).toContain('The plan has not been read yet.');
    const reading = renderSetupView(
      { repo: 'example/shop', running: NOW - 20_000, last: null },
      clock,
    );
    expect(reading).toContain('Reading the plan.');
    expect(reading).not.toContain('setup-step');
  });

  test('the page escapes the repository and starts its own script only', () => {
    const page = renderSetupPage(
      { repo: '<b>x</b>/y', running: null, last: null },
      clock,
      'abc',
      { project: 'shop', projects: [{ id: 'shop', needs: 1 }] },
    );
    expect(page).toContain('&lt;b&gt;x&lt;/b&gt;/y');
    expect(page).toContain(
      '<script type="module" src="/assets/setup.js?v=abc">',
    );
    expect(page.match(/<script/g)).toHaveLength(1);
    expect(page).toContain('href="/setup?project=shop"');
    expect(page).toContain('data-state="unread"');
  });
});

describe('reading on demand', () => {
  test('a read while one is going joins it, and the last outcome replaces the one before', async () => {
    let now = NOW;
    const pending: ((result: PlanRunResult) => void)[] = [];
    const plans = new SetupPlans({
      repo: 'example/shop',
      now: () => now,
      run: () => new Promise((resolve) => pending.push(resolve)),
    });
    expect(plans.status()).toEqual({
      repo: 'example/shop',
      running: null,
      last: null,
    });
    const first = plans.refresh();
    const again = plans.refresh();
    expect(pending).toHaveLength(1);
    expect(again).toBe(first);
    expect(plans.status().running).toBe(NOW);
    now += 30_000;
    pending[0]!(ok());
    await first;
    expect(plans.status().running).toBeNull();
    expect(plans.status().last).toMatchObject({ ok: true, at: NOW + 30_000 });

    // A later failure replaces the plan: the page shows no stale steps.
    const second = plans.refresh();
    expect(pending).toHaveLength(2);
    pending[1]!({ code: 1, stdout: '', stderr: 'setup: gh is not logged in' });
    await second;
    expect(plans.status().last).toMatchObject({
      ok: false,
      error: 'it exited with status 1:\nsetup: gh is not logged in',
    });
  });

  test('a run that throws is a failed read', async () => {
    const plans = new SetupPlans({
      repo: 'example/shop',
      run: () => Promise.reject(new Error('no such file')),
    });
    await plans.refresh();
    expect(plans.status().last).toMatchObject({
      ok: false,
      error: 'it could not run (no such file)',
    });
  });
});

describe('the plan command', () => {
  /** A stand-in for factory.ts that records its arguments and prints `body`. */
  function standIn(body: string) {
    const dir = testTempDir('setup-plan-command-');
    const script = join(dir, 'factory.ts');
    writeFileSync(script, body);
    chmodSync(script, 0o644);
    return { dir, script };
  }

  test('runs setup for the project with --plan --json in its environment', async () => {
    const { dir, script } = standIn(
      `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), home: process.env.FACTORY_HOME, cwd: process.cwd(), stdin: process.stdin.isTTY ?? null }));`,
    );
    const result = await planCommand({
      script,
      repo: 'example/shop',
      env: { ...process.env, FACTORY_HOME: '/homes/shop' },
      cwd: dir,
    })();
    expect(result.code).toBe(0);
    const seen = JSON.parse(result.stdout);
    expect(seen.argv).toEqual(['setup', 'example/shop', '--plan', '--json']);
    expect(seen.home).toBe('/homes/shop');
    expect(seen.stdin).toBeNull();
  });

  test('stops a run that takes too long and says so', async () => {
    const { script } = standIn(
      `process.stderr.write('setup: reading GitHub\\n'); setInterval(() => {}, 1000);`,
    );
    const result = await planCommand({
      script,
      repo: 'example/shop',
      env: process.env,
      timeoutMs: 1500,
    })();
    expect(readingOf(result, NOW)).toEqual({
      ok: false,
      at: NOW,
      error: 'it took longer than 2 s\nsetup: reading GitHub',
    });
  });

  test('kills a run that does not stop when asked', async () => {
    const { script } = standIn(
      `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`,
    );
    const started = Date.now();
    const result = await planCommand({
      script,
      repo: 'example/shop',
      env: process.env,
      timeoutMs: 500,
    })();
    expect(result.failure).toBe('it took longer than 1 s');
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  test('stops a run that prints too much', async () => {
    const { script } = standIn(
      `const line = 'x'.repeat(1024); setInterval(() => process.stdout.write(line), 1);`,
    );
    const result = await planCommand({
      script,
      repo: 'example/shop',
      env: process.env,
      outputLimit: 16 * 1024,
    })();
    expect(result.failure).toBe('it printed more than 16 KiB');
  });
});
