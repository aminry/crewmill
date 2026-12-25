// The `first-work` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps", step 12): detect the open issues a builder slot can take, and when
// there are none print the issue template built from the labels the project
// file declares (its builder roles, its waves and its task label). Goal mode
// (`crewmill goal`) is offered here once it exists; until then the step plans
// by hand and changes nothing.
import {
  performAll,
  type Check,
  type Detected,
  type Question,
  type SetupContext,
  type SetupStep,
} from '../step.ts';

export interface FirstWorkLabels {
  /** The label that marks a task (`type:task`). */
  task: string;
  /** One `role:<label>` per builder seat, in the seats' order. */
  roles: string[];
  /** The waves an issue may name, as labels; empty when any wave starts. */
  waves: string[];
  /** Whether `task.startWaves` limits which waves start fresh tasks. */
  wavesLimited: boolean;
  rolePrefix: string;
  wavePrefix: string;
  epicPrefix: string;
  sizePrefix: string;
}

export interface FirstWorkFacts {
  projectError: string | null;
  repo: string | null;
  labels: FirstWorkLabels | null;
  /** Open issues with a builder role label, newest first. */
  openTasks: { number: number; title: string }[] | null;
  issuesError: string | null;
  /** The issue template, as printed; empty when tasks are open. */
  template: string[];
  goalMode: boolean;
}

export interface FirstWorkStepOptions {
  /** Whether `crewmill goal` exists in this version. */
  goalMode?: boolean;
}

const MAX_LISTED = 5;
/** The issues one role label's query reads. */
const ISSUE_PAGE = 100;
const MAX_TITLE = 60;

/** A title cut to fit one listing line, at a word where it can be. */
function clip(title: string) {
  if (title.length <= MAX_TITLE) return title;
  const cut = title.slice(0, MAX_TITLE - 3);
  const word = cut.lastIndexOf(' ');
  return `${(word > MAX_TITLE / 2 ? cut.slice(0, word) : cut).trimEnd()}...`;
}

/** The issue template for a project's labels: what a builder slot takes. */
export function issueTemplate(repo: string, labels: FirstWorkLabels): string[] {
  const role = labels.roles[0] ?? `${labels.rolePrefix}<role>`;
  const wave = labels.waves[0];
  const later = 'optional; create the label first';
  const rows: [string, string][] = [
    [
      role,
      `the builder role that takes it (${labels.roles.join(', ') || 'no builder seat is configured'})`,
    ],
    labels.wavesLimited
      ? wave
        ? [
            wave,
            `the wave it belongs to; fresh tasks start only in ${labels.waves.join(', ')}`,
          ]
        : [
            `${labels.wavePrefix}<name>`,
            'task.startWaves is empty, so no fresh task starts until it names a wave',
          ]
      : wave
        ? [
            wave,
            `the wave it belongs to (${labels.waves.join(', ')}, or another)`,
          ]
        : [`${labels.wavePrefix}<name>`, `the wave it belongs to (${later})`],
    [labels.task, 'marks it as a task'],
    [`${labels.epicPrefix}<key>`, `the epic it belongs to (${later})`],
    [
      `${labels.sizePrefix}S|M|L`,
      `its size; smaller tasks start first (${later})`,
    ],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  const exampleLabels = [role, ...(wave ? [wave] : []), labels.task].flatMap(
    (label) => ['--label', label],
  );
  return [
    'file each task as one issue:',
    '  title: one outcome a builder can finish in one pull request',
    '  labels:',
    ...rows.map(([label, text]) => `    ${label.padEnd(width)}  ${text}`),
    '  body:',
    '    ## Acceptance criteria',
    '    - what is true once it is done, one line each',
    '    Depends on: issue <N>   (optional: the task starts once issue N closes)',
    `  gh issue create -R ${repo} --title '<title>' ${exampleLabels.join(' ')} --body-file <file>`,
  ];
}

async function detectFirstWork(
  context: SetupContext,
  options: FirstWorkStepOptions,
): Promise<Detected<FirstWorkFacts>> {
  const facts: FirstWorkFacts = {
    projectError: null,
    repo: null,
    labels: null,
    openTasks: null,
    issuesError: null,
    template: [],
    goalMode: options.goalMode ?? false,
  };
  let config;
  try {
    // project.ts reads the project's settings, which may refuse to load.
    ({ PROJECT_CONFIG: config } = await import('../../project.ts'));
  } catch (error) {
    facts.projectError = (error as Error).message;
    return { facts, lines: [`project: unknown (${facts.projectError})`] };
  }
  const declared = config.product.labels;
  const startWaves = config.task.startWaves;
  const labels: FirstWorkLabels = {
    task: declared.task,
    roles: [
      ...new Set(
        config.builderSeats.map((seat) => `${declared.role}${seat.label}`),
      ),
    ],
    waves: [...(startWaves ?? config.task.waveOrder ?? [])].map(
      (wave) => `${declared.wave}${wave}`,
    ),
    wavesLimited: startWaves !== undefined,
    rolePrefix: declared.role,
    wavePrefix: declared.wave,
    epicPrefix: declared.epic,
    sizePrefix: declared.size,
  };
  const repo = config.product.repo;
  facts.repo = repo;
  facts.labels = labels;
  const lines = [`repository: ${repo}`];

  // One query per role label, so open issues of other kinds cannot fill the
  // page and hide the tasks.
  const found = new Map<number, string>();
  let more = false;
  for (const role of labels.roles) {
    const listed = context.run('gh', [
      'issue',
      'list',
      '-R',
      repo,
      '--state',
      'open',
      '--label',
      role,
      '--limit',
      String(ISSUE_PAGE),
      '--json',
      'number,title',
    ]);
    let issues: unknown = null;
    if (listed.code === 0) {
      try {
        issues = JSON.parse(listed.stdout);
      } catch {
        issues = null;
      }
    }
    if (!Array.isArray(issues)) {
      facts.issuesError =
        listed.code === 0
          ? 'gh issue list did not return a list'
          : listed.stderr.trim().split('\n')[0] || `gh exited ${listed.code}`;
      lines.push(`open task issues: unreadable (${facts.issuesError})`);
      return { facts, lines };
    }
    if (issues.length >= ISSUE_PAGE) more = true;
    for (const issue of issues) {
      const { number, title } = (issue ?? {}) as {
        number?: unknown;
        title?: unknown;
      };
      if (typeof number === 'number' && typeof title === 'string')
        found.set(number, title);
    }
  }
  facts.openTasks = [...found]
    .sort(([a], [b]) => b - a)
    .map(([number, title]) => ({ number, title }));
  const open = facts.openTasks;
  if (open.length) {
    lines.push(
      `open task issues: ${open.length}${more ? ' or more' : ''} (${open
        .slice(0, MAX_LISTED)
        .map((one) => `#${one.number} ${clip(one.title)}`)
        .join('; ')}${open.length > MAX_LISTED ? '; ...' : ''})`,
    );
    return { facts, lines };
  }
  facts.template = issueTemplate(repo, labels);
  lines.push(
    `open task issues: none with a builder role label (${labels.roles.join(', ') || 'no builder seat'})`,
    ...facts.template,
  );
  return { facts, lines };
}

export function createFirstWorkStep(
  options: FirstWorkStepOptions = {},
): SetupStep<FirstWorkFacts> {
  return {
    id: 'first-work',
    title: 'the first work: task issues the builders take',

    detect: (context) => detectFirstWork(context, options),

    questions({ facts }, answers): Question[] {
      if (facts.projectError || !facts.openTasks || facts.openTasks.length)
        return [];
      // With goal mode absent there is one way to plan: asked only to check
      // an answer given for it.
      if (!facts.goalMode && !Object.hasOwn(answers, 'firstWork')) return [];
      return [
        {
          id: 'firstWork',
          prompt: 'How should the first work be planned?',
          kind: 'choice',
          options: [
            {
              value: 'template',
              label: 'By hand: file issues from the template',
            },
            ...(facts.goalMode
              ? [
                  {
                    value: 'goal',
                    label: 'Start a goal: the lead plans and files the issues',
                  },
                ]
              : []),
          ],
          suggestion: 'template',
          reason: facts.goalMode
            ? 'the template needs no lead session'
            : 'goal mode is not in this version of Crewmill yet',
        },
      ];
    },

    // The template is printed with the detection; nothing is changed.
    plan: () => [],

    apply: performAll,

    async verify(context): Promise<Check[]> {
      const { facts } = await detectFirstWork(context, options);
      if (facts.projectError)
        return [
          {
            name: 'first work',
            ok: false,
            lines: [`project: unknown (${facts.projectError})`],
            fix: 'set up the project file first, then run crewmill setup --only first-work',
          },
        ];
      if (!facts.openTasks)
        return [
          {
            name: 'first work',
            ok: false,
            lines: [`open task issues: unreadable (${facts.issuesError})`],
            fix: `check that gh can read the issues of ${facts.repo} (gh auth status)`,
          },
        ];
      return [
        {
          name: 'first work',
          ok: true,
          lines: [
            facts.openTasks.length
              ? `open task issues: ${facts.openTasks.length}`
              : 'open task issues: none yet; file the first from the template',
          ],
        },
      ];
    },
  };
}

export const firstWorkStep = createFirstWorkStep();
