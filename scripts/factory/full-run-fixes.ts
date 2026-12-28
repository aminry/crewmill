import {
  FIX_WINDOW,
  SKEW_MS,
  validHold,
  withHeavyRuns,
  type FixHold,
} from './heavy-runs.ts';
import {
  isId,
  actionData,
  isNightly,
  isRelease,
  isSafetyNet,
  type CIRun,
  type CIProject,
} from './release-ci.ts';
import { json, type Runner } from './runner.ts';

type Target = Pick<CIProject, 'repo' | 'base'>;
type Pull = {
  number: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  baseRefName: string;
};
type Listing = { data: { repository: Record<string, Pull> } };

// One bounded request under the ledger lock. Only validated numbers enter
// the selection. The repository is a variable and the reason stays local.
function check(
  run: Runner,
  { repo, base }: Target,
  hold: FixHold,
  named: number[] = [],
): FixHold {
  const fields = hold.pulls
    .map((id) => `p${id}:pullRequest(number:${id}){number state baseRefName}`)
    .join(' ');
  const [owner, name] = repo.split('/');
  const read: Runner = (cmd, args) => run(cmd, args, { timeoutMs: 10000 });
  const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`;
  const variables = ['-f', 'owner=' + owner, '-f', 'name=' + name];
  const args = ['api', 'graphql', '-f', `query=${query}`, ...variables];
  const result = json<Listing>(read, 'gh', args);
  let landed = hold.landed;
  const open = hold.pulls.filter((id) => {
    const pull = result.data.repository['p' + id];
    if (
      pull?.number !== id ||
      pull.baseRefName !== base ||
      !['OPEN', 'CLOSED', 'MERGED'].includes(pull.state)
    )
      throw new Error(`Cannot read #${id} on ${base}`);
    if (named.includes(id) && pull.state !== 'OPEN')
      throw new Error(`#${id} is not open`);
    if (pull.state === 'MERGED') landed = true;
    return pull.state === 'OPEN';
  });
  if (open.length > 10) throw new Error('At most ten open pulls');
  return {
    ...hold,
    landed,
    released: !open.length,
    pulls: open.length ? open : hold.pulls,
  };
}

export function changeHold(
  root: string,
  at: number,
  run: Runner,
  project: Target,
  request?: { pulls: number[]; reason: string },
) {
  return withHeavyRuns(root, (heavy) => {
    const old = heavy.record.fixHold;
    const active = old && !old.released && old.until > at ? old : undefined;
    if (!request) {
      if (old) old.released = true;
      return 'Released main CI hold.';
    }
    const until = active?.until ?? at + FIX_WINDOW;
    if (!validHold({ ...request, until }))
      throw new Error('Expected 1 to 10 distinct pull numbers and a reason');
    const ids = [...new Set([...(active?.pulls ?? []), ...request.pulls])];
    const hold = check(
      run,
      project,
      { ...request, pulls: ids, until, landed: active?.landed },
      request.pulls,
    );
    heavy.record.fixHold = hold;
    return `Holding for #${hold.pulls.join(', #')} until ${new Date(until).toISOString()} or all land or close.`;
  });
}

export interface FixDecision {
  hold?: FixHold;
  due?: boolean;
  pause?: number;
}

export function fullRunFixes(
  root: string,
  at: number,
  run: Runner,
  project: Target,
  runs: CIRun[] | null,
): FixDecision {
  const full = runs?.filter(
    (r) => isNightly(r) || isSafetyNet(r) || isRelease(r),
  );
  const latest = full
    ?.filter(
      (item) => item.status === 'completed' && item.conclusion !== 'cancelled',
    )
    .sort((a, b) => b.id - a.id)[0];
  const red = ['failure', 'timed_out', 'startup_failure'].includes(
    latest?.conclusion ?? '',
  );
  const finished = Date.parse(latest?.updated_at ?? '');
  return withHeavyRuns(root, (heavy) => {
    const saved = heavy.record.redUntil;
    const deadline =
      runs === null
        ? saved
        : red && finished <= at + SKEW_MS
          ? finished + 30 * 60_000
          : undefined;
    const pause = deadline && deadline > at ? deadline : undefined;
    heavy.record.redUntil = pause;
    const old = heavy.record.fixHold;
    if (!old) return { pause };
    const since = old.until - FIX_WINDOW;
    const replacement = full?.find(
      (r) => r.conclusion !== 'cancelled' && Date.parse(r.created_at) > since,
    );
    if (replacement) {
      heavy.replaced(Date.parse(replacement.created_at));
      return { pause };
    }
    let next = old;
    if (!old.released && old.until > at) {
      try {
        next = check(run, project, old);
        heavy.record.fixHold = next;
      } catch {
        return { hold: old };
      }
      if (!next.released) return { hold: next };
    }
    // The lead already used the naming window for this failure.
    if (pause && since >= pause - 30 * 60_000)
      heavy.record.redUntil = undefined;
    return { due: next.landed, pause: heavy.record.redUntil };
  });
}

type Job = { id: number; conclusion: string };
export function personCancelled(run: Runner, repo: string, id: number) {
  const path = `runs/${id}/jobs?per_page=100`;
  const list = actionData<{ jobs: Job[] }>(run, repo, path);
  if (!Array.isArray(list?.jobs)) return false;
  const cancelled = list.jobs.filter((job) => job?.conclusion === 'cancelled');
  return cancelled.slice(0, 5).some((job) => {
    if (!isId(job.id)) return false;
    const url = `repos/${repo}/check-runs/${job.id}/annotations?per_page=100`;
    const result = run('gh', ['api', url], { timeoutMs: 10000 });
    if (result.code !== 0) return false;
    try {
      const notes = JSON.parse(result.stdout) as { message: string }[];
      return notes.some((note) =>
        /^The run was canceled by @[a-z\d-]+\.?$/i.test(note.message),
      );
    } catch {
      return false;
    }
  });
}
