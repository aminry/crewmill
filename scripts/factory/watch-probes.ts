// Factory-side watch checks for shared quota and installation.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from './watch-hook.ts';
import type { Runner } from './runner.ts';

const asRecord = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};

export interface WatchState {
  now: Date;
  cacheMergeProofs?: boolean;
  stateFile: string;
}

/** Under this share of a GitHub limit left it is said: before the lead's 20%. */
const QUOTA_ALERT = 0.3;

/**
 * Every agent and job shares one `gh` login, so a drained limit blinds them
 * all. `rate_limit` costs nothing. The subject is the limit, the state is when
 * it resets (so the line is sent once a window), and the number is the percent
 * left. Whether GitHub answered at all also tells the hardware probe that this
 * Mac is online when no other probe of the pass asked (watch-operations.ts).
 */
export function quotaProbe(run: Runner): {
  answered: boolean;
  lines: string[];
} {
  const answer = run('gh', ['api', 'rate_limit']);
  if (answer.code !== 0) return { answered: false, lines: [] };
  let resources: Record<string, unknown>;
  try {
    resources = asRecord(
      asRecord(JSON.parse(answer.stdout) as unknown).resources,
    );
  } catch {
    return { answered: true, lines: [] };
  }
  const lines = (
    [
      ['core', 'rest'],
      ['graphql', 'graphql'],
    ] as const
  ).flatMap(([name, label]) => {
    const { limit, remaining, reset } = asRecord(resources[name]);
    const share = Number(remaining) / Number(limit);
    const at = new Date(Number(reset) * 1000);
    if (!(share < QUOTA_ALERT) || Number.isNaN(at.getTime())) return [];
    const clock = at.toISOString().slice(11, 16).replace(':', '');
    return [
      `ACTION quota-low quota:github-${label} resets-${clock}Z ${Math.floor(share * 100)}`,
    ];
  });
  return { answered: true, lines };
}

/** Read the verdict written by update.sh, with no GitHub calls. */
export function readFactoryReleaseBlock(root: string) {
  try {
    const match =
      /^([0-9a-f]{40}) ([0-9a-f]{40}) (failure|timed_out|startup_failure|action_required|cancelled)\n$/.exec(
        readFileSync(join(root, 'app-ci-block'), 'utf8'),
      );
    if (!match || match[1] === match[2]) return null;
    const [, installed, target, conclusion] = match;
    return { installed: installed!, target: target!, conclusion: conclusion! };
  } catch {
    return null;
  }
}

/**
 * A `product` inside the factory's app (a folder, or a link even to nothing):
 * the collect tick refuses to run until a person moves it away.
 */
export function appProductLines(root: string): string[] {
  try {
    lstatSync(join(root, 'app', 'product'));
  } catch {
    return [];
  }
  return ['INCIDENT app-product-checkout app:product present 0'];
}
