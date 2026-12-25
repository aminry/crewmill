// The task block of a goal's design plan (docs/plans/easy-setup-and-runtimes.md,
// "Goal mode"): the YAML inside the plan's one `crewmill-tasks` fence, checked
// against tasks.schema.json and then for what a schema cannot say (unique keys,
// known and acyclic dependencies, the project's builder roles). Every error
// names the line of the plan file it is on.
//
// It reads nothing but its arguments, so the factory's CI (check-plan.ts) and
// `crewmill goal check` run the same checks.
import { createRequire } from 'node:module';
import type { ErrorObject, ValidateFunction } from 'ajv';
import { isMap, isSeq, LineCounter, parseDocument, type Node } from 'yaml';
import schema from './tasks.schema.json' with { type: 'json' };

/** The info string of the fence that holds the task block. */
export const TASK_FENCE = 'crewmill-tasks';
/** Where a goal's design plan lives in the project's repository. */
export const PLAN_DIRECTORY = 'docs/plans/';

/** The longest plan the check reads, in characters. */
export const MAX_PLAN = 256 * 1024;
/** The longest error message, since one may quote what the plan holds. */
const MAX_MESSAGE = 300;

export type TaskSize = 'S' | 'M' | 'L';

/**
 * An error message as a terminal and a commit status may show it: it can
 * quote a field name or key from the plan, so each control or line-breaking
 * character is written as a \\u escape, and it is cut at MAX_MESSAGE.
 */
export function printable(text: string): string {
  const safe = text.replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return safe.length <= MAX_MESSAGE
    ? safe
    : `${safe.slice(0, MAX_MESSAGE - 3)}...`;
}

export interface PlanTask {
  key: string;
  title: string;
  role: string;
  acceptance: string[];
  depends: string[];
  size: TaskSize;
  /** The plan file line the task starts on. */
  line: number;
}

export interface PlanError {
  /** 1-based line of the plan file. */
  line: number;
  message: string;
}

export interface PlanCheck {
  /** The fence's opening and closing lines, or null when the plan has no block. */
  block: { start: number; end: number } | null;
  /** The tasks, only when the block has no error. */
  tasks: PlanTask[];
  /** The block's wave and epic without their label prefixes, only when it has no error and names them. */
  wave?: string;
  epic?: string;
  errors: PlanError[];
  /** Set when the plan is over MAX_PLAN and was not read: it may hold a block. */
  oversized?: true;
}

export interface PlanCheckOptions {
  /** The builder roles the project declares; unchecked when absent. */
  roles?: readonly string[];
}

/** Whether a path is a design plan: a Markdown file directly in docs/plans/. */
export function isPlanPath(path: string): boolean {
  return (
    path.startsWith(PLAN_DIRECTORY) &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(path.slice(PLAN_DIRECTORY.length))
  );
}

interface Fence {
  /** 0-based line indexes of the opener and the closer (the last line when unclosed). */
  open: number;
  close: number;
  closed: boolean;
  info: string;
  indent: number;
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;

/** The plan's top-level fenced code blocks, as CommonMark reads them. */
function fences(lines: readonly string[]): Fence[] {
  const found: Fence[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const open = FENCE_OPEN.exec(lines[at]!);
    if (!open) continue;
    const [, indent, marker, rest] = open;
    // A backtick fence's info string may not hold a backtick; a tilde one may.
    if (marker![0] === '`' && rest!.includes('`')) continue;
    const closer = new RegExp(
      `^ {0,3}${marker![0]}{${marker!.length},}[ \\t]*$`,
    );
    let close = at + 1;
    while (close < lines.length && !closer.test(lines[close]!)) close += 1;
    const closed = close < lines.length;
    found.push({
      open: at,
      close: closed ? close : lines.length - 1,
      closed,
      info: rest!.trim().split(/\s+/, 1)[0] ?? '',
      indent: indent!.length,
    });
    at = close;
  }
  return found;
}

const require = createRequire(import.meta.url);
let compiled: ValidateFunction | undefined;
function validator(): ValidateFunction {
  if (!compiled) {
    const { default: Ajv2020 } =
      require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js');
    compiled = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
  }
  return compiled;
}

/** A JSON pointer as YAML path segments: array indexes as numbers. */
function pathOf(pointer: string): (string | number)[] {
  if (!pointer) return [];
  return pointer
    .slice(1)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
    .map((part) => (/^(?:0|[1-9]\d*)$/.test(part) ? Number(part) : part));
}

/** `tasks[2].depends[0]`, for a message. */
function where(path: readonly (string | number)[]): string {
  if (!path.length) return 'the block';
  return path
    .map((part, index) =>
      typeof part === 'number' ? `[${part}]` : index ? `.${part}` : part,
    )
    .join('');
}

const PATTERN_MEANING: Record<string, string> = {
  key: 'a lowercase key: a letter, then letters, digits or hyphens, at most 40',
  role: 'a role name without its label prefix: a lowercase letter, then letters, digits or hyphens',
  label:
    'a label name without its prefix: a letter or digit, then letters, digits, dots, underscores or hyphens, at most 40',
  text: 'one line with text on it',
};

const FIELDS = Object.keys(schema.$defs.task.properties).join(', ');

/** One schema error as a message a plan's author can act on. */
function schemaMessage(error: ErrorObject): string {
  const path = pathOf(error.instancePath);
  const at = where(path);
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    case 'required':
      return `${at} needs ${String(params.missingProperty)}`;
    case 'additionalProperties':
      return path.length
        ? `${at} has an unknown field ${String(params.additionalProperty)} (the fields are ${FIELDS})`
        : `the block has an unknown field ${String(params.additionalProperty)} (the fields are version, wave, epic and tasks)`;
    case 'enum':
      return `${at} must be one of ${(params.allowedValues as unknown[]).join(', ')}`;
    case 'const':
      return `${at} must be ${String(params.allowedValue)}`;
    case 'pattern': {
      const def = /#\/\$defs\/(\w+)\/pattern$/.exec(error.schemaPath)?.[1];
      return `${at} must be ${(def && PATTERN_MEANING[def]) ?? `a string matching ${String(params.pattern)}`}`;
    }
    case 'uniqueItems':
      return `${at} names a key twice`;
    case 'minItems':
      return `${at} needs at least ${String(params.limit)}`;
    case 'maxItems':
      return `${at} has more than ${String(params.limit)} entries`;
    case 'maxLength':
      return `${at} is longer than ${String(params.limit)} characters`;
    case 'type':
      return `${at} must be ${params.type === 'array' ? 'a list' : params.type === 'object' ? 'a mapping' : `a ${String(params.type)}`}`;
    default:
      return `${at} ${error.message ?? 'is invalid'}`;
  }
}

/** Check a design plan's task block; every error names its line of `markdown`. */
export function checkPlan(
  markdown: string,
  options: PlanCheckOptions = {},
): PlanCheck {
  if (markdown.length > MAX_PLAN)
    return {
      block: null,
      tasks: [],
      errors: [
        {
          line: 1,
          message: `the plan has ${markdown.length} characters; a plan holds at most ${MAX_PLAN}`,
        },
      ],
      oversized: true,
    };
  const lines = markdown.split(/\r?\n/);
  const blocks = fences(lines).filter((fence) => fence.info === TASK_FENCE);
  if (!blocks.length)
    return {
      block: null,
      tasks: [],
      errors: [
        {
          line: 1,
          message: `the plan has no task block: end it with a \`\`\`${TASK_FENCE} fence holding the tasks as YAML`,
        },
      ],
    };
  const [fence] = blocks;
  const block = { start: fence!.open + 1, end: fence!.close + 1 };
  const errors: PlanError[] = [];
  const fail = (line: number, text: string) => {
    const message = printable(text);
    if (!errors.some((one) => one.line === line && one.message === message))
      errors.push({ line, message });
  };
  for (const extra of blocks.slice(1))
    fail(
      extra.open + 1,
      `a second ${TASK_FENCE} block: a plan has one, at its end (the first is on line ${block.start})`,
    );
  if (!fence!.closed)
    fail(block.start, `the ${TASK_FENCE} block is not closed`);

  // CommonMark takes the opener's indent off each line of its content.
  const body = lines
    .slice(fence!.open + 1, fence!.closed ? fence!.close : lines.length)
    .map((line) =>
      line.slice(Math.min(fence!.indent, /^ */.exec(line)![0].length)),
    )
    .join('\n');
  const counter = new LineCounter();
  const document = parseDocument(body, {
    lineCounter: counter,
    prettyErrors: false,
  });
  const fileLine = (offset: number) =>
    block.start + counter.linePos(offset).line;
  /** The line a YAML node starts on, else the fallback (the block's first line). */
  const nodeLine = (node: unknown, fallback = block.start + 1) => {
    const offset = (node as Node | undefined)?.range?.[0];
    return offset === undefined ? fallback : fileLine(offset);
  };

  for (const error of document.errors)
    fail(
      fileLine(error.pos[0]),
      `the block is not valid YAML: ${error.message.split('\n')[0]}`,
    );
  if (errors.length) return { block, tasks: [], errors: sorted(errors) };

  const value: unknown = document.toJS();
  const validate = validator();
  const valid = validate(value);
  for (const error of validate.errors ?? []) {
    const path = pathOf(error.instancePath);
    let node: unknown = path.length
      ? document.getIn(path, true)
      : document.contents;
    const extra = (error.params as { additionalProperty?: unknown })
      .additionalProperty;
    if (error.keyword === 'additionalProperties' && isMap(node)) {
      const pair = node.items.find(
        (item) => (item.key as { value?: unknown })?.value === extra,
      );
      node = pair?.key ?? node;
    }
    fail(nodeLine(node), schemaMessage(error));
  }

  // What a schema cannot say, over whatever of each task is readable, so one
  // run shows every error.
  const seq = document.get('tasks', true);
  const items =
    isRecord(value) && Array.isArray(value.tasks) ? value.tasks : [];
  const views: TaskView[] = items.map((item: unknown, index: number) => {
    const task = isRecord(item) ? item : {};
    return {
      index,
      key: typeof task.key === 'string' ? task.key : null,
      role: typeof task.role === 'string' ? task.role : null,
      depends: Array.isArray(task.depends)
        ? task.depends.flatMap((key: unknown, at: number) =>
            typeof key === 'string' ? [{ key, at }] : [],
          )
        : [],
      line: nodeLine(isSeq(seq) ? seq.items[index] : undefined),
    };
  });
  const fieldLine = (view: TaskView, ...field: (string | number)[]) =>
    nodeLine(document.getIn(['tasks', view.index, ...field], true), view.line);

  const first = new Map<string, TaskView>();
  for (const view of views) {
    if (view.key === null) continue;
    const earlier = first.get(view.key);
    if (earlier)
      fail(
        fieldLine(view, 'key'),
        `tasks[${view.index}].key ${view.key} is the key of the task on line ${earlier.line} too`,
      );
    else first.set(view.key, view);
  }
  const roles = options.roles ? new Set(options.roles) : null;
  for (const view of views) {
    if (roles && view.role !== null && !roles.has(view.role))
      fail(
        fieldLine(view, 'role'),
        `tasks[${view.index}].role ${view.role} is not a builder role of the project (${[...roles].join(', ') || 'it has none'})`,
      );
    for (const { key, at } of view.depends) {
      const line = fieldLine(view, 'depends', at);
      if (key === view.key)
        fail(line, `tasks[${view.index}].depends names the task itself`);
      else if (!first.has(key))
        fail(
          line,
          `tasks[${view.index}].depends names ${key}, which no task of the block has`,
        );
    }
  }
  for (const cycle of cycles(views, first))
    fail(
      cycle[0]!.line,
      `the dependencies form a cycle: ${[...cycle, cycle[0]!].map((view) => view.key).join(' -> ')}`,
    );
  if (!valid || errors.length)
    return { block, tasks: [], errors: sorted(errors) };

  const plan = value as {
    wave?: string;
    epic?: string;
    tasks: Omit<PlanTask, 'line'>[];
  };
  const tasks = plan.tasks.map((task, index): PlanTask => ({
    key: task.key,
    title: task.title,
    role: task.role,
    acceptance: task.acceptance,
    depends: task.depends ?? [],
    size: task.size,
    line: views[index]!.line,
  }));
  return {
    block,
    tasks,
    errors: [],
    ...(plan.wave !== undefined ? { wave: plan.wave } : {}),
    ...(plan.epic !== undefined ? { epic: plan.epic } : {}),
  };
}

interface TaskView {
  index: number;
  key: string | null;
  role: string | null;
  /** The string entries of depends, with their positions in it. */
  depends: { key: string; at: number }[];
  line: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Each dependency cycle once, as the tasks on it from where it was found. */
function cycles(
  views: readonly TaskView[],
  byKey: ReadonlyMap<string, TaskView>,
): TaskView[][] {
  const state = new Map<TaskView, 'open' | 'done'>();
  const found: TaskView[][] = [];
  const stack: TaskView[] = [];
  const visit = (view: TaskView) => {
    state.set(view, 'open');
    stack.push(view);
    for (const { key } of view.depends) {
      const next = byKey.get(key);
      if (!next || next === view) continue;
      if (state.get(next) === 'open')
        found.push(stack.slice(stack.indexOf(next)));
      else if (!state.has(next)) visit(next);
    }
    stack.pop();
    state.set(view, 'done');
  };
  for (const view of byKey.values()) if (!state.has(view)) visit(view);
  return found;
}

function sorted(errors: PlanError[]): PlanError[] {
  return [...errors].sort((a, b) => a.line - b.line);
}

/** What the plan's tasks are estimated to cost: the task count times the median finished task. */
export interface PlanEstimate {
  tasks: number;
  /** The median finished task's dollars and how many tasks it is over, or null while unknown. */
  median: { median: number; count: number } | null;
  dollars: number | null;
}

export function estimatePlan(
  tasks: number,
  median: { median: number; count: number } | null,
): PlanEstimate {
  return {
    tasks,
    median,
    dollars: median ? Math.round(tasks * median.median * 100) / 100 : null,
  };
}

const money = (dollars: number) => `$${dollars.toFixed(2)}`;

/** The estimate as one line, short enough for a commit status (at most 140 characters). */
export function estimateLine(estimate: PlanEstimate, samples: number): string {
  const count = `${estimate.tasks} task${estimate.tasks === 1 ? '' : 's'}`;
  return estimate.median && estimate.dollars !== null
    ? `${count}, estimated ${money(estimate.dollars)} (${estimate.tasks} x median ${money(estimate.median.median)} over ${estimate.median.count} tasks)`
    : `${count}, cost unknown until ${samples} finished tasks have a known cost`;
}
