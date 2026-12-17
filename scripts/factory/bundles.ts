import { BUILDER_SEATS } from './builders.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import { deskHoldReasons, issueDecisions } from './issue-decisions.ts';
import { PRODUCT_REPO } from './project.ts';

export const BUNDLE_LABEL = 'bundle';
export const MIN_BUNDLE_MEMBERS = 2;
export const MAX_BUNDLE_MEMBERS = 5;
const issueId = /^[1-9]\d{0,6}$/;

export function issueParent(url: unknown): string | null {
  const prefix = `https://api.github.com/repos/${PRODUCT_REPO}/issues/`;
  if (typeof url !== 'string' || !url.startsWith(prefix)) return null;
  const id = url.slice(prefix.length);
  return issueId.test(id) ? id : null;
}

export function bundleMembers(state: FactoryState, parent: string) {
  return Object.values(state.subjects)
    .filter(
      (issue) => issue.kind === 'issue' && issue.fields.issue_parent === parent,
    )
    .sort((a, b) => Number(a.id) - Number(b.id));
}

export function openBundleMembers(state: FactoryState, parent: string) {
  return bundleMembers(state, parent).filter((issue) => issue.state === 'open');
}

export function holdingBundle(state: FactoryState, member: SubjectState) {
  const parent = state.subjects[`issue:${String(member.fields.issue_parent)}`];
  return parent?.fields.bundle === true &&
    (parent.state === 'open' ||
      (parent.state === 'closed' &&
        parent.fields.issue_closed_as === 'completed'))
    ? parent
    : undefined;
}

const values = (field: unknown) => (Array.isArray(field) ? field : []);

export function bundleProblems(
  state: FactoryState,
  parent: SubjectState,
  decisions = issueDecisions(state),
  finishingSplit = false,
): string[] {
  if (parent.fields.bundle !== true) return [];
  const members = bundleMembers(state, parent.id);
  const open = members.filter((member) => member.state === 'open');
  const {
    bundle_total: total,
    bundle_closed: closed,
    task_role: role,
    wave,
  } = parent.fields;
  const issues = new Set(members.map((member) => member.id));
  const plan = new Set(members.map((member) => member.fields.plan_id));
  const problems: string[] = [];
  if (
    typeof total !== 'number' ||
    typeof closed !== 'number' ||
    open.length !== total - closed
  )
    problems.push('GitHub membership is incomplete');
  if (
    typeof total === 'number' &&
    (total < MIN_BUNDLE_MEMBERS || total > MAX_BUNDLE_MEMBERS) &&
    !(finishingSplit && total === 1)
  )
    problems.push(
      `requires ${MIN_BUNDLE_MEMBERS} to ${MAX_BUNDLE_MEMBERS} members (has ${total})`,
    );
  if (!open.length) problems.push('has no open members');
  if (
    !BUILDER_SEATS.some((seat) => seat.label === role) ||
    typeof wave !== 'string'
  )
    problems.push('requires a builder role and wave');
  if (holdingBundle(state, parent))
    problems.push('cannot be nested in another bundle');
  for (const member of open) {
    const {
      task_role,
      wave: memberWave,
      size,
      blocked_label,
      deferred_label,
      bundle,
      bundle_g6,
    } = member.fields;
    const name = `member #${member.id}`;
    if (task_role !== role || memberWave !== wave)
      problems.push(`${name} must match the bundle role and wave`);
    if (size === 'L') problems.push(`${name} has size:L`);
    if (bundle === true) problems.push(`${name} is itself a bundle`);
    if ((bundle_g6 === true) !== (parent.fields.bundle_g6 === true))
      problems.push(`${name} has a different G6 expectation`);
    if (
      decisions.get(member.id)?.open.some((ask) => ask.fields.for === 'owner')
    )
      problems.push(`${name} has an open owner ask`);
    if (
      blocked_label ||
      member.fields.desk_label_owned ||
      deskHoldReasons(member, decisions.get(member.id)).length
    )
      problems.push(`${name} is blocked`);
    if (deferred_label)
      problems.push(`${name} is deferred by ${String(deferred_label)}`);
    if (
      values(member.fields.issue_dependencies).some((id) => !issues.has(id)) ||
      values(member.fields.depends_on).some((id) => !plan.has(id))
    )
      problems.push(`${name} depends on work outside the bundle`);
  }
  return problems;
}

export interface BundleBrief {
  members: { number: number; title: string; body: string }[];
}
