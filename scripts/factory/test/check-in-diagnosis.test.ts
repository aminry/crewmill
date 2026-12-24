// The task check-in's diagnosis (issue 3, rule 6): the wake an idle session
// gets names each pull request's mover state and the step it asks of it.
import { describe, expect, test } from 'vitest';
import {
  ownerStep,
  pullText,
  wakeMessage,
  type PullDiagnosis,
} from '../check-in-diagnosis.ts';
import { MOVER_STATES } from '../pr-mover.ts';
import { FACTORY, PRODUCT_REPO } from '../project.ts';

const NOW = new Date('2026-12-24T10:00:00Z');
const SESSION = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
const HEAD = 'd69d13370db6134f90d32844ce2931370580c715';
const pull = { repo: PRODUCT_REPO, number: 4007, head: HEAD, draft: true };

describe('the step a mover state asks of the owner', () => {
  test("only the owner's states ask a step", () => {
    expect(
      Object.fromEntries(
        MOVER_STATES.map((state) => [state, ownerStep(state) !== null]),
      ),
    ).toEqual({
      held: false,
      queued: false,
      changes: true,
      'draft-red': true,
      'in-review': false,
      'review-blocked': true,
      'review-owed': false,
      'approved-dirty': true,
      'approved-waiting': true,
      working: true,
    });
    expect(ownerStep('approved-dirty')).toBe(
      'it is approved but conflicts with main: merge main and push',
    );
  });
});

describe('the wake', () => {
  test("names each pull request's state, its age, its step and a pool wait", () => {
    const facts: PullDiagnosis[] = [
      {
        pull,
        mover: {
          state: 'changes',
          since: '2026-12-24T09:20:00Z',
          owner: SESSION,
        },
        pool: {
          runId: 7001,
          jobId: 9002,
          job: 'checks-web',
          labels: ['self-hosted', 'ci-light'],
          waitedMs: 35 * 60_000,
          total: 1,
          free: 0,
        },
      },
      {
        pull: { repo: FACTORY.repo, number: 12, head: null, draft: false },
      },
    ];
    expect(wakeMessage(SESSION, '4099', facts, NOW)).toBe(
      `CHECK-IN: your elapsed-time check-in on issue 4099 has no answer in your handover yet. #4007 (draft, head d69d133, changes for 40m): a gate asked for changes on this head: answer the verdict; waiting 35 min on runner pool self-hosted,ci-light: 0 of 1 runner free, which is the pool's wait, not yours. factory #12 (ready). In the current section of your handover, add one line starting TASK BACKSTOP ${SESSION} followed by "done soon", "blocked: <what>", or "needs more time: <why>", then keep working.`,
    );
  });

  test('says when there is no pull request, and claims none when they could not be read', () => {
    expect(wakeMessage(SESSION, '4099', [], NOW)).toContain(
      'has no answer in your handover yet. You have no open pull request. In the current section',
    );
    expect(wakeMessage(SESSION, '4099', null, NOW)).toBe(
      `CHECK-IN: your elapsed-time check-in on issue 4099 has no answer in your handover yet. In the current section of your handover, add one line starting TASK BACKSTOP ${SESSION} followed by "done soon", "blocked: <what>", or "needs more time: <why>", then keep working.`,
    );
  });

  test('a state the factory holds asks no step of the owner', () => {
    expect(
      pullText(
        {
          pull,
          mover: {
            state: 'in-review',
            since: '2026-12-24T09:59:00Z',
            owner: 'g5',
          },
        },
        NOW,
      ),
    ).toBe('#4007 (draft, head d69d133, in-review for 1m)');
    expect(
      wakeMessage(
        SESSION,
        '4099',
        [
          {
            pull,
            mover: {
              state: 'in-review',
              since: '2026-12-24T09:59:00Z',
              owner: 'g5',
            },
          },
        ],
        NOW,
      ),
    ).toContain(
      '#4007 (draft, head d69d133, in-review for 1m). In the current',
    );
  });
});
