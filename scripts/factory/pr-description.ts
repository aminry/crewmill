import { fixedIssueLines } from '../train/fixed-issues.ts';
import { PLAN_ID, PRODUCT } from './project.ts';

export const { start: blockStart, end: blockEnd } = PRODUCT.prCheck;

function parseBlock(body: string) {
  const rawLines = body.split(/(?<=\n)/u);
  const lines = rawLines.map((line) => line.replace(/\r?\n$/u, ''));
  const start = lines.indexOf(blockStart);
  const end = lines.indexOf(blockEnd);
  if (
    start < 0 ||
    end <= start ||
    lines.lastIndexOf(blockStart) !== start ||
    lines.lastIndexOf(blockEnd) !== end
  ) {
    return undefined;
  }
  return { lines: lines.slice(start + 1, end), rawLines, start, end };
}

function blockSection(body: string): string {
  return parseBlock(body)?.lines.join('\n') ?? '';
}

/** Read the description without allowing generated evidence to become a new input. */
function withoutBlock(body: string): string {
  const block = parseBlock(body);
  if (!block) return body;
  const { rawLines, start, end } = block;
  return [...rawLines.slice(0, start), ...rawLines.slice(end + 1)].join('');
}

/** The exact criterion selection recorded by the run, if unambiguous. */
export function criteriaOf(body: string): string | undefined {
  const fields = [
    ...blockSection(body).matchAll(/^criteria: {2}([^\r\n]+)\r?$/gm),
  ];
  return fields.length === 1 ? fields[0]?.[1] : undefined;
}

/** The tip of main a block was taken against, or none for a block that names no merge. */
export const mainOf = (body: string) =>
  /^main: {2}([0-9a-f]{40})$/m.exec(blockSection(body))?.[1];

export const headOf = (body: string) =>
  /^head: {2}([0-9a-f]{40})$/m.exec(blockSection(body))?.[1];

function* visibleLines(body: string) {
  let fence: string | undefined;
  let comment = false;
  for (const line of body.split('\n')) {
    let text = line.replace(/\r$/, '');
    if (comment) {
      const end = text.indexOf('-->');
      if (end === -1) continue;
      text = text.slice(end + 3);
      comment = false;
    }
    const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (fenceLine?.[1].startsWith(fence) && !fenceLine[2].trim())
        fence = undefined;
      continue;
    }
    if (fenceLine) {
      fence = fenceLine[1];
      continue;
    }
    text = text.replace(/<!--.*?-->/g, '');
    const start = text.indexOf('<!--');
    if (start !== -1) {
      comment = true;
      text = text.slice(0, start);
    }
    yield text;
  }
}

/** Individual criteria named in the PR prose, with bare task refs taking priority. */
export function criterionIds(body: string): string[] {
  const tasks = new Map<string, Set<string> | 'all'>();
  for (const raw of visibleLines(withoutBlock(body))) {
    if (/^ {0,3}>|^(?: {4}|\t)/.test(raw)) continue;
    const line = raw.replace(/`+[^`]*`+/g, '');
    for (const [, list] of line.matchAll(PLAN_ID.coverageRefs)) {
      for (const item of list!.split(/[ \t]*,[ \t]*|[ \t]+and[ \t]+/i)) {
        const [, task, criterion] =
          /^([\w-]+?)(?:\.(AC\d+))?$/i.exec(item) ?? [];
        if (!task || !PLAN_ID.coverageTask.test(task)) continue;
        const known = tasks.get(task);
        if (!criterion) tasks.set(task, 'all');
        else if (known === undefined)
          tasks.set(task, new Set([criterion.toUpperCase()]));
        else if (known !== 'all') known.add(criterion.toUpperCase());
      }
    }
  }
  return [...tasks]
    .flatMap(([task, names]) =>
      names === 'all' ? [] : [...names].map((name) => `${task}.${name}`),
    )
    .sort();
}

/** What a body's pr:check block says (collectors/github.ts keeps it with a pull request's facts). */
export interface BlockFacts {
  blockHead?: string;
  blockMain?: string;
  blockResult?: string;
  blockCriteria?: string[];
}

/** The issues and plan tasks a PR declares for ownership. */
export function refsOf(body: string, branch = ''): string[] {
  const refs = new Set<string>();
  const branchIssue = /(?:^|\/)issue-([1-9]\d{0,6})(?:-|$)/.exec(branch)?.[1];
  if (branchIssue) refs.add(`issue:${branchIssue}`);
  for (const issue of fixedIssueLines(
    body,
    /^ {0,3}(?:(?:Refs?|Fixes):[ \t]*|(?:No-task:[ \t]*)?Part of[ \t]+|No-task:[ \t]*)issue #?([1-9]\d{0,6})(?=$|[ \t.,(:])/i,
  ))
    refs.add(`issue:${issue}`);
  // "Related task: X", "Related task X", "Refs: X.AC1, X.AC2", "Refs X.AC3":
  // a line that opens with the keyword (a list bullet is allowed), then only
  // the list of plan IDs right after it, stopping at the first other word. Prose
  // after the list, such as "Related task: issue 12 (from 1a-OPS-01 item 4 ...)",
  // names nothing: a no-task PR that mentions a task does not hold it.
  // One blank run before the optional separator, which carries its own: two
  // adjacent runs split the same spaces every way (quadratic, G6 on this change).
  const id = String.raw`${PLAN_ID.source}(?:\.AC\d+)?\b`;
  const keyword = String.raw`(?:Related tasks?|Refs?):?[ \t]+`;
  const list = new RegExp(
    String.raw`^[ \t]*(?:[-*][ \t]+)?${keyword}((?:${id})(?:[ \t]*(?:(?:,|;|and|&)[ \t]*)?(?:${keyword})?(?:${id}))*)`,
    'gm',
  );
  for (const line of body.matchAll(list))
    for (const named of line[1].matchAll(PLAN_ID.words))
      refs.add(`task:${named[0]}`);
  return [...refs].sort();
}

/** The pr:check block's facts, or nothing when the body has no block. */
export function blockFacts(body: string): BlockFacts {
  const start = body.indexOf(blockStart);
  if (start < 0) return {};
  const end = body.indexOf(blockEnd, start);
  const block = body.slice(start, end < 0 ? undefined : end);
  const facts: BlockFacts = {};
  const head = headOf(body);
  if (head) facts.blockHead = head;
  const main = mainOf(body);
  if (main) facts.blockMain = main;
  const result = /^RESULT: (\w+)/m.exec(block)?.[1];
  if (result) facts.blockResult = result;
  try {
    const criteria = JSON.parse(criteriaOf(body) ?? 'null') as unknown;
    if (Array.isArray(criteria))
      facts.blockCriteria = criteria.filter(
        (item): item is string => typeof item === 'string',
      );
  } catch {
    // A block without a readable criteria line names none.
  }
  return facts;
}
