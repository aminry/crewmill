import {
  carriedFrom,
  currentHeadReviews,
  g5Approved,
  g6Approved,
  labelsNeedG6,
  observedReviewGates,
} from '../../review-facts.ts';
import type { FactoryState, Subject } from './types.ts';
import type {
  AgentRow,
  IssueCard,
  TaskLink,
  TaskSnapshot,
} from '../ui/data.ts';
import type { TaskRow } from '../../task-cost-report.ts';

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown) =>
  typeof value === 'string' && value ? value : undefined;
const numberOf = (value: unknown) =>
  Number(/^(?:issue:|pr:)?([1-9]\d{0,8})$/.exec(String(value))?.[1]);

export function excludedPull(fields?: Record<string, unknown>) {
  return !!fields?.foreign_head || !!fields?.not_a_pr;
}

export function issueNumbers(fields: Record<string, unknown>) {
  return [
    ...list(fields.refs),
    ...list(fields.closes),
    ...list(fields.fixedIssues),
  ]
    .filter((x) => !String(x).startsWith('pr:'))
    .map(numberOf)
    .filter(Boolean);
}

export function taskLink(
  project: string,
  repository: string,
  kind: 'issue' | 'pr',
  n: number,
): TaskLink {
  return { project, repository, subject: kind + ':' + n, n };
}

// An old landing stays in history after the issue opens again.
function currentPull(issue: Subject, pulls: Subject[]) {
  return pulls.find(
    (p) =>
      p.state !== 'closed' &&
      p.state !== 'landed' &&
      (issue.kind !== 'issue' ||
        !issue.since ||
        !p.updated ||
        Date.parse(p.updated) >= Date.parse(issue.since)),
  );
}

type Position = Pick<IssueCard, 'lane' | 'reason' | 'since'>;
function position(
  n: number,
  issue: Subject,
  plan: Subject | undefined,
  pulls: Subject[],
  claim: string | undefined,
  subjects: Record<string, Subject>,
  landed: Set<number>,
): Position {
  const f = issue.fields ?? {};
  const since = issue.since;
  if (issue.state === 'closed')
    return {
      lane: 'Done',
      reason: str(f.issue_closed_as) ?? 'Closed',
      since: str(f.issue_closed_at) ?? since,
    };
  const landing = pulls.find(
    (p) =>
      p.state === 'landed' &&
      [...list(p.fields?.closes), ...list(p.fields?.fixedIssues)].some(
        (ref) => numberOf(ref) === n,
      ) &&
      // A plan update is not an issue reopening.
      (issue.kind !== 'issue' ||
        !since ||
        Date.parse(str(p.fields?.landed_at) ?? p.since ?? '') >=
          Date.parse(since)),
  );
  if (landing)
    return {
      lane: 'Done',
      reason: 'Landed',
      since: str(landing.fields?.landed_at) ?? landing.since,
    };
  if (
    plan?.state === 'done' &&
    (!since ||
      Date.parse(str(plan.fields?.done_at) ?? plan.since ?? '') >=
        Date.parse(since))
  )
    return {
      lane: 'Done',
      reason: 'Completed',
      since: str(plan.fields?.done_at) ?? plan.since,
    };
  const pr = currentPull(issue, pulls);
  const fields = pr?.fields ?? {};
  const labels = [...list(f.labels), ...list(fields.labels)];
  // The collector resolves issue dependencies only. A plan task can
  // block dispatch before anyone has filed its issue.
  const pendingTask = list(f.depends_on).find(
    (key) =>
      typeof key === 'string' && subjects['task:' + key]?.state !== 'done',
  );
  if (pendingTask)
    return {
      lane: 'Stuck',
      reason: 'Waiting for task:' + String(pendingTask),
      since: issue.updated,
    };
  const prerequisites = Array.isArray(f.waiting_for_issues)
    ? f.waiting_for_issues
    : list(f.issue_dependencies);
  const waits = Array.isArray(f.waiting_on) ? f.waiting_on : [f.waiting_on];
  const dependency = [...prerequisites, ...waits].find((id) => {
    if (typeof id === 'string' && /^(?:factory-)?pr:[1-9]\d*$/.test(id)) {
      return !['landed', 'closed'].includes(subjects[id]?.state ?? '');
    }
    if (typeof id === 'string' && /^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(id))
      return true;
    if (!numberOf(id)) return false;
    const prerequisite = subjects['issue:' + numberOf(id)];
    return prerequisite?.state !== 'closed' && !landed.has(numberOf(id));
  });
  if (dependency)
    return {
      lane: 'Stuck',
      reason:
        'Waiting for ' +
        (/[#:]/.test(String(dependency))
          ? String(dependency)
          : '#' + numberOf(dependency)),
      since: issue.updated,
    };
  if (
    f.blocked_label ||
    f.deferred_label ||
    f.stalled ||
    labels.some((l) =>
      ['hold', 'blocked', 'stalled', 'deferred'].includes(String(l)),
    )
  )
    return {
      lane: 'Stuck',
      reason: str(f.reason) ?? 'On hold',
      since: issue.updated,
    };
  if (pr) {
    const at = pr.since;
    const head = { sha: pr.sha ?? null, fields };
    // The worker can read another project's fold. Use that project's observed
    // gates, plus the mandatory label floor, never the server's own policy.
    const gates = observedReviewGates(fields.reviewGates);
    const changes =
      currentHeadReviews(head).some((review) => review.word === 'CHANGES') ||
      (!!pr.sha && fields.g5Head === pr.sha && fields.g5Verdict === 'CHANGES');
    const needsG6 =
      labelsNeedG6(list(fields.labels)) ||
      fields.reviewGuarded === true ||
      gates?.includes('g6');
    const approved =
      gates !== null &&
      (!gates.includes('g5') || (!!pr.sha && g5Approved(head))) &&
      (!needsG6 || g6Approved(head) || !!carriedFrom(head, 'g6'));
    if (fields.checks_held)
      return {
        lane: 'In review',
        reason: 'Checks held for shared failure',
        since: at,
      };
    if (
      ['failure', 'failed', 'red'].includes(String(fields.ci)) ||
      fields.mergeable === 'CONFLICTING'
    )
      return {
        lane: 'Stuck',
        reason:
          str(fields.reason) ??
          (fields.ci === 'failure' ? 'Checks failed' : 'Changes required'),
        since: at,
      };
    if (changes || pr.state === 'changes')
      return { lane: 'In review', reason: 'Changes requested', since: at };
    if (
      ['queued', 'in-train'].includes(pr.state ?? '') ||
      labels.includes('queued') ||
      fields.train ||
      fields.merged === true ||
      (approved &&
        (fields.draft === false || pr.state !== 'draft' || !!gates?.length))
    )
      return {
        lane: 'Landing',
        reason: fields.train
          ? 'On train ' + String(fields.train)
          : 'Waiting to land',
        since: at,
      };
    if (
      fields.draft === false ||
      ['review', 'ready', 'checking', 'checked'].includes(pr.state ?? '') ||
      fields.blockResult === 'PASS' ||
      pr.state === 'approved' ||
      list(fields.headReviews).length
    )
      return { lane: 'In review', reason: 'Awaiting review', since: at };
    return { lane: 'Working', reason: 'Draft pull request', since: at };
  }
  if (claim)
    return { lane: 'Working', reason: 'Claimed', since: str(f.claimed_at) };
  return { lane: 'Planning', reason: 'Awaiting work', since };
}

export function taskSnapshot(
  state: FactoryState,
  project: string,
  repository: string,
  now: number,
  agents: AgentRow[],
  costs: TaskRow[] = [],
): TaskSnapshot {
  const subjects = state.subjects ?? {};
  const all = Object.values(subjects);
  const plans = new Map<number, Subject>();
  const landed = new Set<number>();
  const linked = new Map<number, Set<number>>();
  function connect(issue: number, pr: number) {
    const pull = subjects['pr:' + pr];
    if (!issue || !pr || excludedPull(pull?.fields)) return;
    if (!linked.has(issue)) linked.set(issue, new Set());
    linked.get(issue)!.add(pr);
  }
  for (const item of all) {
    if (item.kind !== 'task' || item.state === 'dropped') continue;
    const n = numberOf(item.fields?.issue);
    if (n) plans.set(n, item);
    connect(n, numberOf(item.fields?.pr));
  }
  for (const item of all) {
    if (item.kind !== 'pr' || excludedPull(item.fields)) continue;
    if (item.state === 'landed') {
      for (const key of [
        ...list(item.fields?.closes),
        ...list(item.fields?.fixedIssues),
      ]) {
        const n = numberOf(key);
        const opened = subjects['issue:' + n]?.since;
        if (
          !opened ||
          Date.parse(str(item.fields?.landed_at) ?? item.since ?? '') >=
            Date.parse(opened)
        )
          landed.add(n);
      }
    }
    for (const n of issueNumbers(item.fields ?? {}))
      connect(n, numberOf(item.id));
    for (const ref of list(item.fields?.refs))
      if (typeof ref === 'string' && ref.startsWith('task:'))
        connect(numberOf(subjects[ref]?.fields?.issue), numberOf(item.id));
  }
  // An owner marker can be the only evidence before a closing line exists.
  const claims = new Map<string, number[]>();
  for (const item of all) {
    const claimant = str(item.fields?.claimed_by);
    if (
      item.kind !== 'issue' ||
      item.state === 'closed' ||
      !claimant ||
      !(Date.parse(String(item.fields?.claim_until)) > now)
    )
      continue;
    const prefix = claimant.split(':')[1];
    if (!prefix || prefix.length !== 8) continue;
    claims.set(prefix, [...(claims.get(prefix) ?? []), Number(item.id)]);
  }
  for (const item of all) {
    if (item.kind !== 'pr' || excludedPull(item.fields)) continue;
    const owner = str(item.fields?.owner);
    const matches = owner && claims.get(owner.slice(0, 8));
    if (
      matches &&
      matches.length === 1 &&
      !issueNumbers(item.fields ?? {}).length &&
      item.state !== 'closed' &&
      item.state !== 'landed'
    )
      connect(matches[0]!, Number(item.id));
  }
  for (const cost of costs)
    for (const pull of cost.pulls) connect(Number(cost.issue), pull);
  const owners = new Map<number, Set<number>>();
  for (const [issue, prs] of linked)
    for (const pr of prs) {
      if (!owners.has(pr)) owners.set(pr, new Set());
      owners.get(pr)!.add(issue);
    }
  const spend = new Map(costs.map((row) => [Number(row.issue), row]));
  const rows: IssueCard[] = [];
  const ids = new Set(plans.keys());
  for (const item of all)
    if (
      item.kind === 'issue' &&
      (item.fields?.goal ||
        item.fields?.backlog ||
        item.fields?.plan_id ||
        item.fields?.claimed_by)
    )
      ids.add(Number(item.id));
  for (const n of ids) {
    if (!n) continue;
    const plan =
      plans.get(n) ??
      subjects['task:' + String(subjects['issue:' + n]?.fields?.plan_id)];
    const issue = subjects['issue:' + n] ?? plan;
    if (!issue) continue;
    const f = issue.fields ?? {};
    const pulls = [...(linked.get(n) ?? [])].map((id) =>
      taskLink(project, repository, 'pr', id),
    );
    const prs = pulls
      .flatMap((link) => subjects[link.subject] ?? [])
      .sort(
        (a, b) =>
          (Date.parse(b.updated ?? '') || 0) -
          (Date.parse(a.updated ?? '') || 0),
      );
    const claim =
      issue.state !== 'closed' && Date.parse(String(f.claim_until)) > now
        ? str(f.claimed_by)
        : undefined;
    const owner =
      issue.state !== 'closed' ? currentPull(issue, prs) : undefined;
    const marker = str(owner?.fields?.owner);

    const [role, prefix] = claim?.split(':') ?? [
      str(owner?.fields?.owner_role) ?? owner?.role,
      marker,
    ];
    const matches = agents.filter(
      (a) =>
        (!role || a.role === role) &&
        prefix &&
        prefix.length >= 8 &&
        a.id.startsWith(prefix),
    );
    const agent = matches.length === 1 ? matches[0] : undefined;
    const cost = spend.get(n);
    const shared = pulls.find((link) => (owners.get(link.n)?.size ?? 0) > 1);

    rows.push({
      ...taskLink(project, repository, 'issue', n),
      title: issue.title ?? plan?.title ?? 'Issue ' + n,
      ...position(n, issue, plan, prs, claim, subjects, landed),
      role: role ?? agent?.role ?? str(f.task_role),
      session: agent?.id,
      model: agent?.model ?? undefined,
      pulls,
      sharedPr: shared?.n,
      ...(cost
        ? {
            spend: {
              total: cost.total,
              incomplete: !!cost.missing.length,
            },
          }
        : {}),
    });
  }
  return {
    project,
    repository,
    generatedAt: state.generated_at,
    stale:
      !state.generated_at || !(Date.parse(state.generated_at) >= now - 600000),
    rows,
  };
}
