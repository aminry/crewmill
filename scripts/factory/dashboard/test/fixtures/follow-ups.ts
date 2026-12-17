import type { FactoryState } from '../../src/types.ts';
import { tonight } from './tonight.ts';

/**
 * The night's state with backlog issues as the collector keeps them: follow-ups
 * of wave 2a (open and closed), a plan task's own issue, and a wave that exists
 * only as a label.
 */
export function withFollowUps(): FactoryState {
  const { state } = tonight();
  const add = (
    number: number,
    wave: string,
    epic: string | null,
    open: boolean,
    extra: Record<string, unknown> = {},
  ) => {
    state.subjects![`issue:${number}`] = {
      kind: 'issue',
      id: String(number),
      title: `issue ${number}`,
      state: open ? 'open' : 'closed',
      fields: {
        backlog: true,
        wave,
        ...(epic ? { epic } : {}),
        ...extra,
      },
    };
  };
  add(901, '2a', 'E7', true);
  add(902, '2a', 'E7', true);
  add(903, '2a', 'E7', false);
  add(904, '2a', 'OPS', true);
  add(905, '2a', null, false);
  // The plan counts this one: it is a task's own issue.
  add(906, '2a', 'E7', true, { plan_id: '2a-E7-01' });
  const ci = { epic_title: 'CI v2 - faster, cheaper CI' };
  add(910, 'ci-v2', 'INF', true, ci);
  add(911, 'ci-v2', 'INF', true, ci);
  add(912, 'ci-v2', 'INF', false, ci);
  return state;
}
