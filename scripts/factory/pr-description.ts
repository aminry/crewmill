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
