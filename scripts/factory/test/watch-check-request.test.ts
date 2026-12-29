// Requested checks (check-request.ts) in the watch: a head with no request is
// its owner's next step, not a review to ask, and a required check a request
// left unrun is a stall said to the owner.
import { expect, test } from 'vitest';
import { checkRequestFacts, CHECKS_NUDGE_MS } from '../check-request.ts';
import { emptyState, foldLines } from '../fold.ts';
import { PRODUCT } from '../project.ts';
import type { CheckRequestSettings } from '../project-types.ts';
import { REVIEW_POLICY } from '../project.ts';
import { watchLines } from '../resets/watch.ts';
import { HANDOFF_WAIT_MS } from '../seat-handoff.ts';

const NOW = new Date('2026-12-23T12:00:00Z');
const head = 'a'.repeat(40);
const ago = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString();
const settings: CheckRequestSettings = {
  kind: 'label',
  label: 'run-heavy',
  checks: ['Heavy suite'],
  alsoRequired: ['Draft checks'],
};
const beat = JSON.stringify({
  v: 1,
  ts: ago(1),
  by: 'collector:github',
  op: 'collect',
  subject: 'collector:github',
  fields: { ok: true },
});

function lines(
  fields: Record<string, unknown>,
  request: CheckRequestSettings | null = settings,
) {
  const state = emptyState();
  foldLines(state, [beat]);
  state.subjects['pr:2001'] = {
    kind: 'pr',
    state: 'review',
    sha: head,
    since: ago(200),
    fields: {
      draft: false,
      foreign_head: false,
      reviewReadyAt: ago(40),
      headAt: ago(40),
      ci: 'success',
      labels: [],
      ...fields,
    },
  } as never;
  return watchLines(
    state,
    NOW,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    REVIEW_POLICY,
    request,
  ).filter((line) => !line.startsWith('NOTE'));
}

const asked = {
  checks_requested_head: head,
  checks_requested_at: ago(20),
  checksReadAt: Date.parse(ago(1)),
};

test('an early absence cannot age into a stall while collection lags', () => {
  const request = NOW.getTime() - 162_000;
  const fields = {
    checks_requested_head: head,
    checks_requested_at: new Date(request).toISOString(),
    requestedChecks: 'absent',
    requiredChecksMissing: ['Draft checks'],
  };
  for (const checksReadAt of [undefined, request - 1, request + 22_000]) {
    expect(lines({ ...fields, checksReadAt })).toEqual([]);
  }
  expect(lines({ ...fields, checksReadAt: request + 121_000 })).toEqual([
    `ACTION checks-missing pr:2001 ${head} 2`,
  ]);
});

test('without a check request a green ready head is asked for review, as before', () => {
  expect(lines({}, null)).toEqual([
    `ACTION review-ready pr:2001 g5:${head} 40`,
  ]);
});

test('the nudge waits as long as a hand-off for CHANGES', () => {
  expect(CHECKS_NUDGE_MS).toEqual(HANDOFF_WAIT_MS.changes);
});

test('a head with no request asks no review and nudges its owner after the hand-off wait', () => {
  expect(lines({ headAt: ago(29) })).toEqual([]);
  expect(lines({ headAt: ago(30) })).toEqual([
    `ACTION checks-not-requested pr:2001 ${head} 30`,
  ]);
  // A priority pull request is nudged sooner.
  expect(
    lines({ headAt: ago(15), labels: [PRODUCT.labels.trainPriority] }),
  ).toEqual([`ACTION checks-not-requested pr:2001 ${head} 15`]);
  // A request for an earlier head is no request for this one.
  expect(
    lines({ checks_requested_head: 'b'.repeat(40), headAt: ago(30) }),
  ).toEqual([`ACTION checks-not-requested pr:2001 ${head} 30`]);
  // A red cheap stage is the builder's to fix first, and a held one waits.
  expect(lines({ ci: 'failure' })).toEqual([]);
  expect(lines({ labels: ['hold'] })).toEqual([]);
});

test('requested checks that have not passed hold the review, telling nobody', () => {
  expect(lines({ ...asked, requestedChecks: 'pending' })).toEqual([]);
  expect(lines({ ...asked, requestedChecks: 'failure' })).toEqual([]);
  expect(lines({ ...asked, requestedChecks: 'success' })).toEqual([
    `ACTION review-ready pr:2001 g5:${head} 40`,
  ]);
});

test('a required check missing past the grace is a stall, and no review is asked', () => {
  expect(
    lines({
      ...asked,
      requestedChecks: 'success',
      requiredChecksMissing: ['Draft checks'],
    }),
  ).toEqual([`ACTION checks-missing pr:2001 ${head} 20`]);
  // Within the grace it is still a wait.
  expect(
    lines({
      ...asked,
      checks_requested_at: ago(1),
      requestedChecks: 'success',
      requiredChecksMissing: ['Draft checks'],
    }),
  ).toEqual([]);
});

test('a requested check that never ran is a stall past the grace', () => {
  expect(lines({ ...asked, requestedChecks: 'absent' })).toEqual([
    `ACTION checks-missing pr:2001 ${head} 20`,
  ]);
  expect(
    lines({ ...asked, checks_requested_at: ago(1), requestedChecks: 'absent' }),
  ).toEqual([]);
});

test('a draft head with no request is not nudged while its builder works', () => {
  expect(
    lines({ draft: true, headAt: ago(60) }).filter((line) =>
      line.includes('checks-'),
    ),
  ).toEqual([]);
  expect(lines({ draft: true, headAt: ago(60) }, null)).toEqual([]);
});

test('a request moves from queued through failure and green to a missing gate using collected facts alone', () => {
  const observe = (
    status: string,
    conclusion: string | null,
    items: { name: string; conclusion: string }[] = [],
  ) =>
    lines({
      ...asked,
      ...checkRequestFacts(items, settings, {
        askedAt: asked.checks_requested_at,
        suites: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              databaseId: 20,
              status,
              conclusion,
              workflowRun: {
                databaseId: 40,
                event: 'pull_request',
                createdAt: ago(19),
                file: { path: '.github/workflows/draft-checks.yml' },
              },
            },
          ],
        },
      }),
    });
  expect(observe('QUEUED', null)).toEqual([]);
  expect(
    observe('COMPLETED', 'FAILURE', [
      { name: 'Compile', conclusion: 'FAILURE' },
      { name: 'Heavy suite', conclusion: 'SKIPPED' },
    ]),
  ).toEqual([]);
  expect(
    observe('COMPLETED', 'SUCCESS', [
      { name: 'Draft checks', conclusion: 'SUCCESS' },
      { name: 'Heavy suite', conclusion: 'SUCCESS' },
    ]),
  ).toEqual([`ACTION review-ready pr:2001 g5:${head} 40`]);
  expect(observe('COMPLETED', 'SUCCESS')).toEqual([
    `ACTION checks-missing pr:2001 ${head} 20`,
  ]);
  expect(lines({ ...asked, requestedChecks: 'unknown' })).toEqual([]);
});
