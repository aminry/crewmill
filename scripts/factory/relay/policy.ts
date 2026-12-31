// What the command relay runs for a session on a remote host
// (docs/plans/remote-runtime.md, "Commands, `gh` and git: the relay"): an
// allow-list of `crewmill`, `crewmill-task` and `gh` forms, each with the
// options it takes, which session kinds may use it, and which of its
// arguments name a file. Anything else is refused with the reason.
//
// The relay client on the host and the relay on the installation read the
// same table: the client to send a file argument's content in its place, the
// relay to decide. Only the relay's decision counts.
//
// Every form is parsed the way the command's own parser reads it, and a
// token the two could read differently is refused, so no argument can carry
// an option the allow-list does not name:
// - `crewmill` (Node's `parseArgs` and hand-written parsers): long options
//   only, given as `--name value`; a value that starts with `-` is refused,
//   since `parseArgs` would read it as an option.
// - `crewmill-task` (task-main.ts): long options only, as `--name value`,
//   where the value is the next word whatever it is; a word that starts with
//   `-` is never a positional.
// - `gh` (pflag): `--name value`, `--name=value`, or a short option alone
//   (`-R value`); combined short options are refused.

export const RELAY_COMMANDS = ['crewmill', 'crewmill-task', 'gh'] as const;
export type RelayCommand = (typeof RELAY_COMMANDS)[number];

export const isRelayCommand = (value: unknown): value is RelayCommand =>
  (RELAY_COMMANDS as readonly unknown[]).includes(value);

/** The kinds of session a remote host runs (settings.ts `HOST_ROLES`). */
export type SessionKind = 'builder' | 'review';

/** What the relay knows of the session a request is for, from its record. */
export interface RelaySession {
  kind: SessionKind;
  /** Its `FACTORY_AGENT_ROLE`: a builder's slot, or a review's gate (`g5`, `g6`). */
  role: string;
  /** Its workspace's branch, when its record names one. */
  branch?: string;
}

/** `flag` takes no value; `value` one; `list` one, repeatable; `file` names a file the client sends. */
type OptionKind = 'flag' | 'value' | 'list' | 'file';

interface Parsed {
  words: string[];
  positionals: string[];
  /** Each option given, by its long name, with its values. */
  options: Map<string, string[]>;
  /** The arguments that name a file: their index in the argument list, and whether the path follows `=` in it. */
  files: FileArgument[];
}

export interface FileArgument {
  /** The argument's index in the command's argument list. */
  index: number;
  /** The option it belongs to. */
  option: string;
  /** The path follows `--option=` in the same argument. */
  inline: boolean;
  /** The path as given; `-` is standard input. */
  path: string;
}

interface Form {
  /** The words that name it after the command, as `['pr', 'view']`. */
  words: readonly string[];
  kinds: readonly SessionKind[];
  /** How many positionals follow the words: at least, at most. */
  positionals: readonly [number, number];
  options?: Readonly<Record<string, OptionKind>>;
  /** gh's one-letter options, by the long name they stand for. */
  short?: Readonly<Record<string, string>>;
  /** A gh form that names the pull request of the current branch when it names none. */
  infersBranch?: true;
  /** Why this request of the form is refused, or null. */
  check?(
    parsed: Parsed,
    session: RelaySession,
    files: FileContents,
  ): string | null;
}

/** The content of the file arguments the client sent, by argument index (standard input as `-`). */
export type FileContents = (argument: FileArgument) => Buffer | undefined;

export type Decision =
  | {
      ok: true;
      /** The arguments to run, with the session's branch added where gh would infer it. */
      args: string[];
      files: FileArgument[];
    }
  | { ok: false; reason: string };

const BOTH: readonly SessionKind[] = ['builder', 'review'];
const BUILDER: readonly SessionKind[] = ['builder'];
const REVIEW: readonly SessionKind[] = ['review'];

/** Why every landing command is refused. */
export const LANDING =
  'landing commands run only in the factory merge job, never from a session';
/** Why every call that reads the login or makes a credential that lasts is refused. */
export const CREDENTIAL =
  'reads the login or makes a credential that lasts (keys, deploy keys, tokens, webhooks, secrets, collaborators), which no relayed call may';

const TASK_COMMON = {
  title: 'value',
  link: 'list',
  role: 'value',
  note: 'value',
} as const;

const CREWMILL_FORMS: readonly Form[] = [
  { words: ['--version'], kinds: BOTH, positionals: [0, 0] },
  { words: ['status'], kinds: BOTH, positionals: [0, 0] },
  { words: ['roster'], kinds: BOTH, positionals: [0, 0] },
  { words: ['version'], kinds: BOTH, positionals: [0, 0] },
  { words: ['config', 'show'], kinds: BOTH, positionals: [0, 0] },
  {
    words: ['send'],
    kinds: BOTH,
    positionals: [2, 2],
    options: { interrupt: 'flag' },
  },
  {
    words: ['review'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: { head: 'value', again: 'value', checklist: 'flag' },
  },
  {
    words: ['verdict'],
    kinds: REVIEW,
    positionals: [2, 2],
    options: { as: 'value', head: 'value', 'body-file': 'file' },
    check: (parsed, session) => {
      const as = parsed.options.get('as');
      return as?.length === 1 && as[0] === session.role
        ? null
        : `a ${session.role} review posts its verdict only --as ${session.role}`;
    },
  },
];

/** Why a crewmill command off the list is refused, where there is more to say. */
const CREWMILL_REFUSED: Readonly<Record<string, string>> = {
  'factory-merge': LANDING,
  landed: LANDING,
  'land-as-is': LANDING,
  queue: LANDING,
  requeue: LANDING,
  'fork-release': "fork-release is the lead's, never a remote session's",
  contract:
    "contract runs read a checkout's committed head on the installation, which a remote session's worktree is not",
};

/**
 * Without --body-file, pr-open and pr-edit read a file in the scratch root of
 * the shell they run in, which for a relayed one is the installation's: the
 * relay client names the session's own file on its host instead.
 */
function bodyFileNamed(parsed: Parsed, verb: string): string | null {
  return parsed.options.get('body-file')?.length === 1
    ? null
    : `crewmill-task ${verb} needs --body-file, which the relay client adds from $FACTORY_SCRATCH/pr-body-$CREWMILL_SESSION_ID.md`;
}

const TASK_FORMS: readonly Form[] = [
  { words: ['claim'], kinds: BUILDER, positionals: [1, 1] },
  { words: ['next'], kinds: BUILDER, positionals: [0, 0] },
  { words: ['release'], kinds: BUILDER, positionals: [1, 1] },
  {
    words: ['wait'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: { 'resume-pr': 'value' },
  },
  {
    words: ['pr-open'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: {
      title: 'value',
      'body-file': 'file',
      repo: 'value',
      base: 'value',
    },
    check: (parsed) => bodyFileNamed(parsed, 'pr-open'),
  },
  {
    words: ['pr-edit'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: { 'body-file': 'file' },
    check: (parsed) => bodyFileNamed(parsed, 'pr-edit'),
  },
  { words: ['adopt'], kinds: BUILDER, positionals: [1, 1] },
  {
    // The worktree is on the host: the client sends its head, which the
    // command compares with the pull request's (check-request.ts).
    words: ['request-checks'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: { 'worktree-head': 'value' },
    check: (parsed) =>
      parsed.options.get('worktree-head')?.length === 1
        ? null
        : 'request-checks needs the worktree head, which the relay client sends',
  },
  { words: ['show'], kinds: BOTH, positionals: [1, 1] },
  {
    words: ['list'],
    kinds: BOTH,
    positionals: [0, 0],
    options: { kind: 'value', state: 'value', role: 'value' },
  },
  {
    words: ['note'],
    kinds: BUILDER,
    positionals: [2, 2],
    options: TASK_COMMON,
  },
  { words: ['eta'], kinds: BUILDER, positionals: [2, 2], options: TASK_COMMON },
  {
    words: ['blocked'],
    kinds: BUILDER,
    positionals: [2, 2],
    options: TASK_COMMON,
  },
  {
    words: ['unblock'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: TASK_COMMON,
  },
  {
    words: ['ready'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: { ...TASK_COMMON, sha: 'value' },
  },
  {
    words: ['done'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: { ...TASK_COMMON, pr: 'value' },
  },
  {
    words: ['decision'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: {
      ...TASK_COMMON,
      question: 'value',
      summary: 'value',
      option: 'list',
      recommend: 'value',
      why: 'value',
      for: 'value',
      context: 'list',
      due: 'value',
      approval: 'value',
    },
  },
];

const TASK_REFUSED: Readonly<Record<string, string>> = {
  withdraw: "withdraw is the lead's",
  'shared-check': 'shared-check is for the lead',
  'grant-round': "grant-round is the lead's",
};

const JSON_OUT = { json: 'value', jq: 'value', template: 'value' } as const;
const JSON_SHORT = { q: 'jq', t: 'template' } as const;
const REPO = { repo: 'value' } as const;
const REPO_SHORT = { R: 'repo' } as const;
const BODY = {
  body: 'value',
  'body-file': 'file',
  'edit-last': 'flag',
} as const;
const BODY_SHORT = { b: 'body', F: 'body-file' } as const;

const GH_FORMS: readonly Form[] = [
  { words: ['--version'], kinds: BOTH, positionals: [0, 0] },
  { words: ['version'], kinds: BOTH, positionals: [0, 0] },
  {
    words: ['pr', 'view'],
    kinds: BOTH,
    positionals: [0, 1],
    infersBranch: true,
    options: { ...JSON_OUT, ...REPO, comments: 'flag' },
    short: { ...JSON_SHORT, ...REPO_SHORT, c: 'comments' },
  },
  {
    words: ['pr', 'diff'],
    kinds: BOTH,
    positionals: [0, 1],
    infersBranch: true,
    options: { ...REPO, 'name-only': 'flag', patch: 'flag', color: 'value' },
    short: REPO_SHORT,
  },
  {
    words: ['pr', 'checks'],
    kinds: BOTH,
    positionals: [0, 1],
    infersBranch: true,
    options: { ...JSON_OUT, ...REPO, required: 'flag' },
    short: { ...JSON_SHORT, ...REPO_SHORT },
  },
  {
    words: ['pr', 'list'],
    kinds: BOTH,
    positionals: [0, 0],
    options: {
      ...JSON_OUT,
      ...REPO,
      state: 'value',
      label: 'list',
      author: 'value',
      assignee: 'value',
      head: 'value',
      base: 'value',
      search: 'value',
      limit: 'value',
      draft: 'flag',
    },
    short: {
      ...JSON_SHORT,
      ...REPO_SHORT,
      s: 'state',
      l: 'label',
      A: 'author',
      a: 'assignee',
      H: 'head',
      B: 'base',
      S: 'search',
      L: 'limit',
      d: 'draft',
    },
  },
  {
    words: ['pr', 'comment'],
    kinds: BUILDER,
    positionals: [0, 1],
    infersBranch: true,
    options: { ...BODY, ...REPO },
    short: { ...BODY_SHORT, ...REPO_SHORT },
  },
  {
    words: ['pr', 'ready'],
    kinds: BUILDER,
    positionals: [0, 1],
    infersBranch: true,
    options: { ...REPO },
    short: REPO_SHORT,
  },
  {
    words: ['issue', 'view'],
    kinds: BOTH,
    positionals: [1, 1],
    options: { ...JSON_OUT, ...REPO, comments: 'flag' },
    short: { ...JSON_SHORT, ...REPO_SHORT, c: 'comments' },
  },
  {
    words: ['issue', 'list'],
    kinds: BOTH,
    positionals: [0, 0],
    options: {
      ...JSON_OUT,
      ...REPO,
      state: 'value',
      label: 'list',
      author: 'value',
      assignee: 'value',
      search: 'value',
      limit: 'value',
      milestone: 'value',
      mention: 'value',
    },
    short: {
      ...JSON_SHORT,
      ...REPO_SHORT,
      s: 'state',
      l: 'label',
      A: 'author',
      a: 'assignee',
      S: 'search',
      L: 'limit',
      m: 'milestone',
    },
  },
  {
    words: ['issue', 'comment'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: { ...BODY, ...REPO },
    short: { ...BODY_SHORT, ...REPO_SHORT },
  },
  {
    words: ['issue', 'create'],
    kinds: BUILDER,
    positionals: [0, 0],
    options: {
      ...REPO,
      title: 'value',
      body: 'value',
      'body-file': 'file',
      label: 'list',
    },
    short: { ...REPO_SHORT, t: 'title', b: 'body', F: 'body-file', l: 'label' },
  },
  {
    words: ['issue', 'edit'],
    kinds: BUILDER,
    positionals: [1, 1],
    options: { ...REPO, 'add-label': 'list', 'remove-label': 'list' },
    short: REPO_SHORT,
  },
  {
    words: ['run', 'view'],
    kinds: BOTH,
    positionals: [1, 1],
    options: {
      ...JSON_OUT,
      ...REPO,
      log: 'flag',
      'log-failed': 'flag',
      job: 'value',
      attempt: 'value',
      'exit-status': 'flag',
      verbose: 'flag',
    },
    short: {
      ...JSON_SHORT,
      ...REPO_SHORT,
      j: 'job',
      a: 'attempt',
      v: 'verbose',
    },
  },
  {
    words: ['run', 'list'],
    kinds: BOTH,
    positionals: [0, 0],
    options: {
      ...JSON_OUT,
      ...REPO,
      branch: 'value',
      workflow: 'value',
      event: 'value',
      status: 'value',
      commit: 'value',
      user: 'value',
      created: 'value',
      limit: 'value',
    },
    short: {
      ...JSON_SHORT,
      ...REPO_SHORT,
      b: 'branch',
      w: 'workflow',
      e: 'event',
      s: 'status',
      c: 'commit',
      u: 'user',
      L: 'limit',
    },
  },
  {
    words: ['repo', 'view'],
    kinds: BOTH,
    positionals: [0, 1],
    options: { ...JSON_OUT, branch: 'value' },
    short: { ...JSON_SHORT, b: 'branch' },
  },
  {
    words: ['api'],
    kinds: BOTH,
    positionals: [1, 1],
    options: {
      method: 'value',
      header: 'list',
      field: 'list',
      'raw-field': 'list',
      input: 'file',
      jq: 'value',
      template: 'value',
      paginate: 'flag',
      slurp: 'flag',
      include: 'flag',
      silent: 'flag',
      cache: 'value',
      preview: 'list',
    },
    short: {
      X: 'method',
      H: 'header',
      F: 'field',
      f: 'raw-field',
      q: 'jq',
      t: 'template',
      i: 'include',
      p: 'preview',
    },
    check: (parsed, session) => apiRefusal(parsed, session),
  },
];

/** Why a gh form off the list is refused, where there is more to say: the longest matching words win. */
const GH_REFUSED: readonly [readonly string[], string][] = [
  [['auth'], CREDENTIAL],
  [['ssh-key'], CREDENTIAL],
  [['gpg-key'], CREDENTIAL],
  [['secret'], CREDENTIAL],
  [['variable'], "a repository's Actions variables are its owner's settings"],
  [['repo', 'deploy-key'], CREDENTIAL],
  [['codespace'], CREDENTIAL],
  [['pr', 'merge'], LANDING],
  [
    ['pr', 'create'],
    'sessions open pull requests with crewmill-task pr-open, which stamps the owner markers',
  ],
  [
    ['pr', 'status'],
    "gh pr status reads the installation checkout's branch, not the session's: use gh pr view",
  ],
  [
    ['pr', 'checkout'],
    'gh pr checkout changes the local repository, which runs through the git relay, not this one',
  ],
  [
    ['run', 'watch'],
    'gh run watch polls the shared API: wait for the factory notice',
  ],
  [['extension'], 'gh extensions run code of their own on the installation'],
  [['alias'], 'gh aliases can stand for any command'],
  [['config'], "gh's configuration belongs to the installation"],
];

/** Path segments of the REST API that read or make a lasting credential. */
const CREDENTIAL_SEGMENTS = new Set([
  'keys',
  'gpg_keys',
  'ssh_signing_keys',
  'hooks',
  'secrets',
  'collaborators',
  'invitations',
  'authorizations',
  'tokens',
  'access_tokens',
  'personal-access-tokens',
  'personal-access-token-requests',
  'credential-authorizations',
  'registration-token',
  'remove-token',
  'installation',
  'installations',
  'codespaces',
]);

/** The writes a builder's gh api call may make: method and path. */
const API_WRITES: readonly [string, RegExp][] = [
  ['POST', /^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/],
  ['PATCH', /^repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/],
  ['POST', /^repos\/[^/]+\/[^/]+\/issues\/\d+\/labels$/],
  ['DELETE', /^repos\/[^/]+\/[^/]+\/issues\/\d+\/labels\/[^/]+$/],
  ['POST', /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/comments\/\d+\/replies$/],
];

/** The paths any session's gh api call may read. */
const API_READS = [
  /^repos\/[^/]+\/[^/]+(\/.*)?$/,
  /^search\/[a-z]+$/,
  /^users\/[^/]+(\/.*)?$/,
  /^user$/,
  /^rate_limit$/,
];

/** The GraphQL mutations a builder's gh api graphql call may run. */
export const GRAPHQL_MUTATIONS = new Set([
  'addComment',
  'updateIssueComment',
  'markPullRequestReadyForReview',
  'addLabelsToLabelable',
  'removeLabelsFromLabelable',
]);

/** The forms of a command, and why the forms off its list are refused. */
function table(command: RelayCommand) {
  switch (command) {
    case 'crewmill':
      return { forms: CREWMILL_FORMS, style: 'node' as const };
    case 'crewmill-task':
      return { forms: TASK_FORMS, style: 'task' as const };
    case 'gh':
      return { forms: GH_FORMS, style: 'gh' as const };
  }
}

function named(command: RelayCommand, args: readonly string[]): string | null {
  if (command !== 'gh') {
    // project-select.ts takes `--project` out of the whole command line
    // before the command's own parser sees it, whatever option it follows,
    // so a word anywhere would choose another project.
    const flag = (name: string) =>
      args.some((arg) => arg === name || arg.startsWith(`${name}=`));
    if (flag('--project'))
      return "the relay runs every command for the session's own project, so it takes no --project";
    if (flag('--installation'))
      return "the relay runs every command for the session's own installation, so it takes no --installation";
  }
  if (command === 'crewmill') return CREWMILL_REFUSED[args[0] ?? ''] ?? null;
  if (command === 'crewmill-task') return TASK_REFUSED[args[0] ?? ''] ?? null;
  let found: string | null = null;
  let length = 0;
  for (const [words, reason] of GH_REFUSED)
    if (words.length > length && words.every((word, i) => args[i] === word)) {
      found = reason;
      length = words.length;
    }
  return found;
}

/** The form a command line names: the longest whose words begin it. */
function formOf(forms: readonly Form[], args: readonly string[]) {
  let found: Form | undefined;
  for (const form of forms)
    if (
      form.words.every((word, i) => args[i] === word) &&
      form.words.length > (found?.words.length ?? 0)
    )
      found = form;
  return found;
}

const shown = (command: RelayCommand, form: Form) =>
  [command, ...form.words].join(' ');

/** Read a command line as its own parser does; a string says why it is refused. */
function parse(
  command: RelayCommand,
  form: Form,
  args: readonly string[],
  style: 'node' | 'task' | 'gh',
): Parsed | string {
  const parsed: Parsed = {
    words: [...form.words],
    positionals: [],
    options: new Map(),
    files: [],
  };
  const name = shown(command, form);
  const offList = (option: string) =>
    `${option} is not on the allow-list of ${name}`;
  let rest = false;
  for (let i = form.words.length; i < args.length; i++) {
    const arg = args[i]!;
    if (rest || !arg.startsWith('-') || arg === '-') {
      if (style !== 'gh' && arg.startsWith('-'))
        return `${name} takes no argument that starts with -: ${arg}`;
      parsed.positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      if (style !== 'gh') return `${name} takes no --`;
      rest = true;
      continue;
    }
    let long: string;
    let inline: string | undefined;
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      long = equals < 0 ? arg.slice(2) : arg.slice(2, equals);
      if (equals >= 0) {
        if (style !== 'gh')
          return `give ${name}'s options as --name value, not --name=value`;
        inline = arg.slice(equals + 1);
      }
    } else {
      if (style !== 'gh' || arg.length !== 2)
        return style === 'gh'
          ? `give each of ${name}'s short options apart, with its value as the next argument: ${arg}`
          : offList(arg);
      const mapped = form.short?.[arg[1]!];
      if (!mapped) return offList(arg);
      long = mapped;
    }
    const kind = form.options?.[long];
    if (!kind) return offList(arg.startsWith('--') ? `--${long}` : arg);
    if (kind === 'flag') {
      if (inline !== undefined) return `--${long} takes no value`;
      parsed.options.set(long, [...(parsed.options.get(long) ?? []), '']);
      continue;
    }
    let value: string;
    let index = i;
    if (inline !== undefined) value = inline;
    else {
      if (i + 1 >= args.length) return `--${long} needs a value`;
      value = args[++i]!;
      index = i;
      if (
        style === 'node' &&
        value.startsWith('-') &&
        !(kind === 'file' && value === '-')
      )
        return `--${long}'s value must not start with -`;
    }
    // gh reads `-` as standard input; crewmill and crewmill-task would read
    // a file named `-` in the installation's checkout.
    if (kind === 'file' && value === '-' && style !== 'gh')
      return `${name} reads --${long} from a file, not standard input: name the file`;
    const values = parsed.options.get(long) ?? [];
    if (values.length && kind !== 'list') return `--${long} is given twice`;
    parsed.options.set(long, [...values, value]);
    if (kind === 'file')
      parsed.files.push({
        index,
        option: long,
        inline: inline !== undefined,
        path: value,
      });
  }
  const [least, most] = form.positionals;
  if (parsed.positionals.length < least || parsed.positionals.length > most)
    return least === most
      ? `${name} takes ${least} argument${least === 1 ? '' : 's'}`
      : `${name} takes ${least} to ${most} arguments`;
  return parsed;
}

/**
 * The file arguments of a command line, for the relay client to send, or why
 * the line is refused. It does not know the session, so the relay may still
 * refuse what this lets through.
 */
export function fileArguments(
  command: RelayCommand,
  args: readonly string[],
): FileArgument[] | string {
  const refused = named(command, args);
  if (refused) return refused;
  const { forms, style } = table(command);
  const form = formOf(forms, args);
  if (!form) return offTheList(command, args);
  const parsed = parse(command, form, args, style);
  return typeof parsed === 'string' ? parsed : parsed.files;
}

function offTheList(command: RelayCommand, args: readonly string[]) {
  const words = args.filter((arg) => !arg.startsWith('-')).slice(0, 2);
  return `${[command, ...words].join(' ')} is not on the relay's allow-list for remote sessions`;
}

/** Whether a request may run for this session, and the arguments it runs with. */
export function decide(
  command: RelayCommand,
  args: readonly string[],
  session: RelaySession,
  files: FileContents = () => undefined,
): Decision {
  const refuse = (reason: string): Decision => ({ ok: false, reason });
  if (args.length > 200) return refuse('too many arguments');
  for (const arg of args)
    if (arg.length > 65536 || arg.includes('\0'))
      return refuse('an argument is too long or holds a NUL');
  const refused = named(command, args);
  if (refused) return refuse(refused);
  const { forms, style } = table(command);
  const form = formOf(forms, args);
  if (!form) return refuse(offTheList(command, args));
  if (!form.kinds.includes(session.kind))
    return refuse(
      `${shown(command, form)} is not for a ${session.kind} session`,
    );
  const parsed = parse(command, form, args, style);
  if (typeof parsed === 'string') return refuse(parsed);
  if (command === 'gh') {
    const repo = parsed.options.get('repo');
    if (repo && !repo.every((one) => /^[\w.-]+\/[\w.-]+$/.test(one)))
      return refuse('--repo names a repository as owner/name');
    for (const jq of parsed.options.get('jq') ?? [])
      if (/\$ENV|\benv\b|\binput|\$__prog|\bdebug\b|\bstderr\b/.test(jq))
        return refuse("--jq may not read the relay's environment or input");
  }
  const reason = form.check?.(parsed, session, files) ?? null;
  if (reason) return refuse(reason);
  const out = [...args];
  if (form.infersBranch && parsed.positionals.length === 0) {
    if (!session.branch)
      return refuse(
        `the session's record names no branch, so ${shown(command, form)} must name its pull request`,
      );
    out.push(session.branch);
  }
  return { ok: true, args: out, files: parsed.files };
}

/** Why a gh api call is refused, or null. */
function apiRefusal(parsed: Parsed, session: RelaySession): string | null {
  const endpoint = parsed.positionals[0]!.replace(/^\//, '');
  const path = endpoint.split('?')[0]!;
  // No escape in the path: GitHub decodes one, so `key%73` would be `keys`
  // past the segment checks below. A query string may hold them.
  if (
    /:\/\/|\.\.|\/\/|\\/.test(endpoint) ||
    !/^[\w.{}/?&=%+,:@~-]+$/.test(endpoint) ||
    path.includes('%')
  )
    return `gh api takes a path on the API, not ${JSON.stringify(endpoint)}`;
  const fields = [
    ...(parsed.options.get('field') ?? []),
    ...(parsed.options.get('raw-field') ?? []),
  ];
  for (const value of parsed.options.get('field') ?? [])
    if (/^[^=]*=@/.test(value))
      return 'gh api reads no field from a file (-F key=@path): put the value in the request';
  for (const value of fields)
    if (!/^[^=]+=/.test(value)) return 'a gh api field is key=value';
  for (const header of parsed.options.get('header') ?? [])
    if (!/^\s*(accept|x-github-api-version)\s*:/i.test(header))
      return 'gh api takes only Accept and X-GitHub-Api-Version headers';
  const given = parsed.options.get('method')?.[0]?.toUpperCase();
  const input = parsed.files[0];
  const method = given ?? (fields.length || input ? 'POST' : 'GET');
  if (
    path
      .split('/')
      .some((segment) => CREDENTIAL_SEGMENTS.has(segment.toLowerCase()))
  )
    return `gh api ${path}: ${CREDENTIAL}`;
  if (path === 'graphql') {
    if (method !== 'POST') return 'gh api graphql is a POST';
    // A JSON body could name its query twice, and which one GitHub's parser
    // keeps is not the relay's to guess: the query comes as a field.
    if (input)
      return 'gh api graphql takes its query as -f query=..., not --input';
    let query: string | undefined;
    {
      // gh sends -f fields before -F ones, so a later key wins on GitHub but
      // not here: take one query, and no query[...] parts.
      const queries = fields.filter((value) => /^query(=|\[)/.test(value));
      if (queries.length > 1) return 'gh api graphql takes one query field';
      if (queries[0]?.startsWith('query=')) query = queries[0].slice(6);
      else if (queries.length) return 'gh api graphql takes the query whole';
    }
    if (query === undefined) return 'gh api graphql needs a query';
    const operations = graphqlOperations(query);
    if (typeof operations === 'string') return `gh api graphql: ${operations}`;
    for (const operation of operations) {
      if (operation.type === 'subscription')
        return 'gh api graphql serves no subscription';
      if (operation.type !== 'mutation') continue;
      if (session.kind !== 'builder')
        return `gh api graphql mutations are not for a ${session.kind} session`;
      for (const field of operation.fields)
        if (!GRAPHQL_MUTATIONS.has(field))
          return `the GraphQL mutation ${field} is not on the relay's allow-list`;
    }
    return null;
  }
  if (method === 'GET')
    return API_READS.some((read) => read.test(path))
      ? null
      : `gh api ${path} is not on the relay's allow-list of reads`;
  if (session.kind !== 'builder')
    return `gh api ${method} is not for a ${session.kind} session`;
  return API_WRITES.some(
    ([one, pattern]) => one === method && pattern.test(path),
  )
    ? null
    : `gh api ${method} ${path} is not on the relay's allow-list of writes`;
}

type Token = { kind: 'name' | 'punct' | 'value'; text: string };
const NAME = /[_A-Za-z][_0-9A-Za-z]*/y;
const NUMBER = /-?\d+(\.\d+)?([eE][+-]?\d+)?/y;

function tokens(document: string): Token[] | string {
  const found: Token[] = [];
  let i = 0;
  while (i < document.length) {
    const char = document[i]!;
    if (/[\s,\ufeff]/.test(char)) {
      i++;
      continue;
    }
    if (char === '#') {
      while (
        i < document.length &&
        document[i] !== '\n' &&
        document[i] !== '\r'
      )
        i++;
      continue;
    }
    if (document.startsWith('"""', i)) {
      // As the GraphQL grammar reads it: an escaped triple quote (\""") is
      // four characters of the string, and the first """ after the opening
      // one that is not part of one ends it.
      let at = i + 3;
      while (at < document.length && !document.startsWith('"""', at))
        at += document.startsWith('\\"""', at) ? 4 : 1;
      if (at >= document.length) return 'an unterminated block string';
      found.push({ kind: 'value', text: '' });
      i = at + 3;
      continue;
    }
    if (char === '"') {
      let at = i + 1;
      while (at < document.length && document[at] !== '"') {
        if (document[at] === '\n') return 'an unterminated string';
        at += document[at] === '\\' ? 2 : 1;
      }
      if (at >= document.length) return 'an unterminated string';
      found.push({ kind: 'value', text: '' });
      i = at + 1;
      continue;
    }
    if (document.startsWith('...', i)) {
      found.push({ kind: 'punct', text: '...' });
      i += 3;
      continue;
    }
    if ('!$&()=:@[]{}|'.includes(char)) {
      found.push({ kind: 'punct', text: char });
      i++;
      continue;
    }
    NAME.lastIndex = i;
    const name = NAME.exec(document)?.[0];
    if (name) {
      found.push({ kind: 'name', text: name });
      i += name.length;
      continue;
    }
    NUMBER.lastIndex = i;
    const number = NUMBER.exec(document)?.[0];
    if (number) {
      found.push({ kind: 'value', text: number });
      i += number.length;
      continue;
    }
    return `an unexpected character ${JSON.stringify(char)}`;
  }
  return found;
}

/**
 * The operations of a GraphQL document, with each mutation's top-level
 * fields, or why it cannot be read. A mutation whose fields cannot all be
 * seen (a fragment spread at its top level) is refused.
 */
export function graphqlOperations(
  document: string,
):
  { type: 'query' | 'mutation' | 'subscription'; fields: string[] }[] | string {
  const list = tokens(document);
  if (typeof list === 'string') return list;
  let i = 0;
  const at = (text: string) =>
    list[i]?.text === text && list[i]?.kind === 'punct';
  /** Skip a balanced group that starts at `i` with `open`. */
  const skip = (open: string, close: string): boolean => {
    if (!at(open)) return false;
    let depth = 0;
    for (; i < list.length; i++) {
      const token = list[i]!;
      if (token.kind !== 'punct') continue;
      if (token.text === open) depth++;
      else if (token.text === close && --depth === 0) {
        i++;
        return true;
      }
    }
    return false;
  };
  const directives = (): boolean => {
    while (at('@')) {
      i++;
      if (list[i]?.kind !== 'name') return false;
      i++;
      if (at('(') && !skip('(', ')')) return false;
    }
    return true;
  };
  const operations: {
    type: 'query' | 'mutation' | 'subscription';
    fields: string[];
  }[] = [];
  while (i < list.length) {
    if (at('{')) {
      if (!skip('{', '}')) return 'an unbalanced selection';
      operations.push({ type: 'query', fields: [] });
      continue;
    }
    const word = list[i];
    if (word?.kind !== 'name')
      return 'an operation must start with a keyword or {';
    if (word.text === 'fragment') {
      i++;
      while (i < list.length && !at('{')) i++;
      if (!skip('{', '}')) return 'an unbalanced fragment';
      continue;
    }
    if (
      word.text !== 'query' &&
      word.text !== 'mutation' &&
      word.text !== 'subscription'
    )
      return `an unknown definition ${word.text}`;
    i++;
    if (list[i]?.kind === 'name') i++;
    if (at('(') && !skip('(', ')')) return 'unbalanced variables';
    if (!directives()) return 'an unreadable directive';
    if (!at('{')) return 'an operation without a selection';
    if (word.text !== 'mutation') {
      if (!skip('{', '}')) return 'an unbalanced selection';
      operations.push({ type: word.text, fields: [] });
      continue;
    }
    i++;
    const fields: string[] = [];
    while (i < list.length && !at('}')) {
      if (at('...')) return 'a mutation whose fields come from a fragment';
      if (list[i]?.kind !== 'name') return 'an unreadable mutation';
      let field = list[i]!.text;
      i++;
      if (at(':')) {
        i++;
        if (list[i]?.kind !== 'name') return 'an unreadable alias';
        field = list[i]!.text;
        i++;
      }
      fields.push(field);
      if (at('(') && !skip('(', ')')) return 'unbalanced arguments';
      if (!directives()) return 'an unreadable directive';
      if (at('{') && !skip('{', '}')) return 'an unbalanced selection';
    }
    if (!at('}')) return 'an unbalanced mutation';
    i++;
    if (!fields.length) return 'an empty mutation';
    operations.push({ type: 'mutation', fields });
  }
  if (!operations.length) return 'no operation';
  return operations;
}
