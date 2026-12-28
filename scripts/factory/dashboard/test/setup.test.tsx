import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from 'preact-render-to-string';
import { describe, expect, test } from 'vitest';
import { printable } from '../../printable.ts';
import type { ApplyOutcome, ApplyStatus } from '../src/setup-apply.ts';
import {
  planCommand,
  readSetupPlan,
  readingOf,
  SetupPlans,
  type PlanRunResult,
  type SetupStatus,
} from '../src/setup-plan.ts';
import { setupPayloadData, type ApplyView } from '../src/setup-render.ts';
import { ClockContext } from '../ui/parts.tsx';
import type { SetupPayload } from '../ui/setup-data.ts';
import { SetupBody, type ApplyNote } from '../ui/setup.tsx';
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

/**
 * How the page shows one line of plan text: printable, then HTML-escaped as
 * Preact writes text (`&`, `<` and `"`; a lone `>` cannot start markup).
 */
const asText = (value: string) =>
  printable(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;');

function statusOf(result: PlanRunResult, at = NOW - 5 * 60_000): SetupStatus {
  return { repo: 'example/shop', running: null, last: readingOf(result, at) };
}

/** The page's markup for one payload, as the browser first draws it. */
function draw(
  payload: SetupPayload,
  options: { interactive?: boolean; notes?: Record<string, ApplyNote> } = {},
) {
  return render(
    <ClockContext.Provider value={clock}>
      <SetupBody
        payload={payload}
        interactive={options.interactive ?? false}
        notes={options.notes}
      />
    </ClockContext.Provider>,
  );
}

/** The page's markup for one status, as `/api/setup` sends it. */
const page = (status: SetupStatus, apply?: ApplyView) =>
  draw(setupPayloadData(status, clock, apply), {
    interactive: apply?.interactive ?? false,
  });

/** Every string in a payload, wherever it sits. */
function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value && typeof value === 'object')
    return Object.values(value).flatMap(stringsOf);
  return [];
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
  const html = page(statusOf(ok()));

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

  test('says each step’s state and the plan’s summary once', () => {
    expect(html).toContain(
      '3 steps, <span class="hl">1 waiting on answers</span>, 1 with changes to make.',
    );
    expect(html).toContain('in place</span>');
    expect(html).toContain('waiting on answers</span>');
    expect(html).toContain('6 changes, needs a yes</span>');
    expect(html).toContain(
      'This step starts paid sessions, so once its questions are answered its changes need the owner’s yes.',
    );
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
    const view = page(statusOf(ok(JSON.stringify(plan))));
    expect(view).toContain(
      'it writes a repository ruleset, so a session never makes these changes; only the owner’s passkey or their own shell does.',
    );
    expect(view).not.toContain('only with the owner’s recorded yes');
  });

  test('shows the plan’s age and who it was read as', () => {
    expect(html).toContain(
      `as the owner, as of <time datetime="${new Date(NOW - 5 * 60_000).toISOString()}">5 min ago</time>`,
    );
    expect(html).toContain(
      'Read with <span class="mono setup-command">crewmill setup example/shop <span>--plan</span> <span>--json</span></span> as the owner',
    );
  });

  test('every plan string reaches the page printable, before it is drawn', () => {
    const { view } = setupPayloadData(statusOf(ok()), clock);
    const strings = stringsOf(view);
    for (const value of strings)
      expect(value).not.toMatch(
        /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u,
      );
    for (const label of [ESCAPED_LABEL, BIDI_LABEL])
      expect(strings.some((one) => one.includes(printable(label)))).toBe(true);
    // The page's data is JSON as it is: nothing is lost on the way.
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  test('shows markup and escape sequences from the plan as literal text', () => {
    // No element from the plan's strings reaches the page.
    expect(html).not.toMatch(/<img|<script|<\/pre><script/i);
    expect(html).not.toContain('onerror="');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;>.yml');
    expect(html).toContain('&lt;/pre>&lt;script>alert(2)&lt;/script>');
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
    const status: SetupStatus = {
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
    };
    const payload = setupPayloadData(status, clock);
    expect(payload.state).toBe('error');
    expect(payload.view.read).toEqual({
      ok: false,
      at: new Date(NOW - 60_000).toISOString(),
      error: `it exited with status 1:\nsetup: cannot read ${MARKUP_NAME}`,
    });
    const failed = draw(payload);
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('failed, as of <time');
    expect(failed).toContain(`setup: cannot read ${asText(MARKUP_NAME)}`);
    expect(failed).not.toContain('setup-step');
    for (const step of SETUP_PLAN.steps)
      expect(failed).not.toContain(asText(step.title));
  });

  test('before the first read, says so; while reading, says since when', () => {
    const unread = page({ repo: 'example/shop', running: null, last: null });
    expect(unread).toContain('The plan has not been read yet.');
    expect(unread).toContain('data-state="unread"');
    const status: SetupStatus = {
      repo: 'example/shop',
      running: NOW - 20_000,
      last: null,
    };
    expect(setupPayloadData(status, clock).view.reading).toBe(
      new Date(NOW - 20_000).toISOString(),
    );
    const reading = page(status);
    expect(reading).toContain('Reading the plan.');
    expect(reading).toContain('data-state="running"');
    expect(reading).not.toContain('setup-step');
    // Refresh waits for the read going.
    expect(reading).toMatch(
      /<button type="button" class="setup-refresh" disabled[^>]*>.*Reading…<\/button>/,
    );
  });

  test('a read going over a shown plan keeps the plan and says it reads again', () => {
    const view = page({ ...statusOf(ok()), running: NOW - 1000 });
    expect(view).toContain('Reading the plan.');
    expect(view.match(/class="sheet setup-step"/g)).toHaveLength(3);
  });

  test('the page escapes the repository and says it only reads the plan', () => {
    const view = page({ repo: '<b>x</b>/y', running: null, last: null });
    expect(view).toContain('What setup finds for &lt;b>x&lt;/b>/y,');
    expect(view).toContain('crewmill setup &lt;b>x&lt;/b>/y');
    expect(view).not.toContain('<b>');
    expect(view).toContain(
      'This page only reads the plan; the lead or the owner’s terminal makes the changes.',
    );
    expect(view).toContain('data-state="unread"');
    expect(view).not.toContain('setup-apply');
  });
});

describe('Apply on the setup view', () => {
  const DIGEST = '0123456789abcdef';
  const idle: ApplyStatus = { running: null, results: {} };
  const outcome = (over: Partial<ApplyOutcome> = {}): ApplyOutcome => ({
    step: 'github-settings',
    digest: DIGEST,
    outcome: 'applied',
    device: 'iphone',
    output: '[1/1] github-settings: GitHub labels\n  github-settings: done\n',
    started: NOW - 2 * 60_000,
    ended: NOW - 60_000,
    ...over,
  });

  test('offers answer-only drafts, never open or unsigned steps', () => {
    const plan = structuredClone(SETUP_PLAN);
    const noChanges = plan.steps[0]!;
    noChanges.digest = DIGEST;
    const waiting = plan.steps[1]!;
    waiting.digest = DIGEST;
    const plain = { ...noChanges, id: 'unchanged', digest: null };
    plan.steps.push(plain);
    const status = statusOf(ok(JSON.stringify(plan)));
    const payload = setupPayloadData(status, clock, {
      status: idle,
      interactive: true,
    });
    const read = payload.view.read;
    if (!read?.ok) throw new Error('Missing plan');
    const offer = (id: string) =>
      read.steps.find((s) => s.id === id)!.apply!.offer;
    expect(offer(noChanges.id)).toEqual({ digest: DIGEST });
    expect(offer(waiting.id)).toBeNull();
    expect(offer(plain.id)).toBeNull();
    expect(draw(payload, { interactive: true })).toContain(
      'Saves the answers and verifies this step',
    );
  });

  test('the wizard requires both the signed listener and an interactive page', () => {
    const status = statusOf(ok());
    const view = (interactive: boolean) =>
      setupPayloadData(status, clock, { status: idle, interactive });
    expect(draw(view(true), { interactive: true })).toContain('Start setup');
    expect(draw(view(false), { interactive: true })).not.toContain(
      'Start setup',
    );
    expect(draw(view(true), { interactive: false })).not.toContain(
      'Start setup',
    );
  });

  test('account checklists are schema-valid and every option is printable', () => {
    const plan = structuredClone(SETUP_PLAN);
    const list = plan.steps[2]!.questions[0]!;
    list.listChoices = ['first', 'other\raccount'];
    expectPlanSchema(plan);
    const read = setupPayloadData(statusOf(ok(JSON.stringify(plan))), clock)
      .view.read;
    if (!read?.ok) throw new Error('Missing plan');
    const escaped = printable('other\raccount');
    expect(escaped).not.toContain('\r');
    expect(read.steps[2]!.questions[0]!.options).toEqual([
      { value: 'first', label: 'first' },
      { value: escaped, label: escaped },
    ]);
  });

  test('the tailnet page offers Apply for a step with changes; this Mac’s page only says where it is', () => {
    const tailnet = page(statusOf(ok()), { status: idle, interactive: true });
    expect(tailnet).toMatch(
      new RegExp(
        `<button type="button" class="primary setup-apply" data-step="github-settings" data-digest="${DIGEST}"><svg[^]*?</svg>Apply</button>`,
      ),
    );
    // Steps with nothing to change or open questions have nothing to apply.
    expect(tailnet.match(/class="primary setup-apply"/g)).toHaveLength(1);
    expect(tailnet).toContain(
      `Makes exactly the 6 changes above (plan <span class="mono">${DIGEST}</span>), with your passkey.`,
    );
    expect(tailnet).toContain(
      'Apply makes one step’s changes with your passkey; setup checks the plan again just before, and refuses one that changed.',
    );
    const local = page(statusOf(ok()), { status: idle, interactive: false });
    expect(local).not.toContain('setup-apply"');
    expect(local).toContain(
      `Apply this step from the dashboard on the tailnet, with the owner’s passkey (plan <span class="mono">${DIGEST}</span>).`,
    );
    expect(local).toContain(
      'Here it only reads the plan; Apply, with the owner’s passkey, is on the dashboard on the tailnet.',
    );
    // A page that is not the tailnet's never offers the button, whatever the data says.
    const payload = setupPayloadData(statusOf(ok()), clock, {
      status: idle,
      interactive: true,
    });
    expect(draw(payload, { interactive: false })).not.toContain(
      'class="primary setup-apply"',
    );
  });

  test('a step’s latest outcome shows with its output, closed when it applied', () => {
    const view = page(statusOf(ok()), {
      status: { running: null, results: { 'github-settings': outcome() } },
      interactive: true,
    });
    expect(view).toContain('class="setup-result" data-outcome="applied"');
    expect(view).toContain(
      `Applied <time datetime="${new Date(NOW - 2 * 60_000).toISOString()}">2 min ago</time> with the passkey of iphone, for plan <span class="mono">${DIGEST}</span>.`,
    );
    expect(view).toContain('  github-settings: done');
    expect(view).toContain('<details data-key="apply:github-settings">');
    // The step can be applied again.
    expect(view).toContain('class="primary setup-apply"');
  });

  test('a failed apply’s output is open and shown as text', () => {
    const status = {
      running: null,
      results: {
        'github-settings': outcome({
          outcome: 'failed',
          output: `setup: stopped at github-settings: <img src=x onerror=alert(1)> failed\n${ESCAPED_LABEL}\n`,
        }),
      },
    };
    const payload = setupPayloadData(statusOf(ok()), clock, {
      status,
      interactive: true,
    });
    const step = payload.view.read?.ok
      ? payload.view.read.steps.find((one) => one.id === 'github-settings')
      : undefined;
    expect(step?.apply?.result?.output).toBe(
      `setup: stopped at github-settings: <img src=x onerror=alert(1)> failed\n${printable(ESCAPED_LABEL)}\n`,
    );
    const view = draw(payload, { interactive: true });
    expect(view).toContain('class="setup-result" data-outcome="failed"');
    expect(view).toContain(
      'setup: stopped at github-settings: &lt;img src=x onerror=alert(1)> failed',
    );
    expect(view).not.toContain('<img');
    expect(view).toContain(asText(ESCAPED_LABEL));
    // The output of a failure is open, so the owner sees why at once.
    expect(view).toContain('<details data-key="apply:github-settings" open>');
    expect(view).toContain('Failed. Started <time');
    // This Mac's page shows the outcome too, without the button.
    const local = page(statusOf(ok()), { status, interactive: false });
    expect(local).toContain('class="setup-result" data-outcome="failed"');
    expect(local).not.toContain('class="primary setup-apply"');
  });

  test('a stale or refused apply says so', () => {
    for (const [kind, words] of [
      [
        'stale',
        'Not applied: the plan changed before it ran. Refresh and check the new preview before applying again. Asked <time',
      ],
      ['refused', 'Refused by setup. Asked <time'],
    ] as const) {
      const view = page(statusOf(ok()), {
        status: {
          running: null,
          results: { 'github-settings': outcome({ outcome: kind }) },
        },
        interactive: true,
      });
      expect(view).toContain(`data-outcome="${kind}"`);
      expect(view).toContain(words);
    }
  });

  test('while a step applies, the view says so and offers no Apply', () => {
    const payload = setupPayloadData(statusOf(ok()), clock, {
      status: {
        running: {
          step: 'github-settings',
          digest: DIGEST,
          device: 'iphone',
          started: NOW - 30_000,
        },
        // The outcome before shows again once this run ends.
        results: { 'github-settings': outcome({ outcome: 'failed' }) },
      },
      interactive: true,
    });
    expect(payload.state).toBe('applying');
    const view = draw(payload, { interactive: true });
    expect(view).toContain(
      `Applying plan <span class="mono">${DIGEST}</span> with the passkey of iphone, since <time datetime="${new Date(NOW - 30_000).toISOString()}">1 min ago</time>.`,
    );
    expect(view).not.toContain('setup-apply"');
    expect(view).not.toContain('setup-result');
    expect(view).toMatch(
      /class="setup-refresh" disabled[^>]*>.*Applying…<\/button>/,
    );
  });

  test('another step’s apply keeps this one’s button, disabled', () => {
    const view = page(statusOf(ok()), {
      status: {
        running: {
          step: 'runtime',
          digest: DIGEST,
          device: 'iphone',
          started: NOW,
        },
        results: {},
      },
      interactive: true,
    });
    expect(view).toMatch(
      /class="primary setup-apply" data-step="github-settings" data-digest="[0-9a-f]+" disabled/,
    );
  });

  test('says under a step why Apply did not run, with a way to read the plan again', () => {
    const payload = setupPayloadData(statusOf(ok()), clock, {
      status: idle,
      interactive: true,
    });
    const view = draw(payload, {
      interactive: true,
      notes: {
        'github-settings': {
          text: 'Not applied: The setup plan changed since this page showed it.',
          reload: true,
        },
      },
    });
    expect(view).toContain('class="setup-apply-status" role="alert"');
    expect(view).toContain(
      'Not applied: The setup plan changed since this page showed it.',
    );
    expect(view).toContain('Refresh the plan</button>');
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
