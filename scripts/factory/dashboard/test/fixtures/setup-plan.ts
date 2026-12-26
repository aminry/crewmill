/**
 * A `crewmill setup --plan --json` plan for the setup page's tests and the
 * browser check: a step with nothing to change, one waiting on open questions
 * (a choice and a secret), and one with a change of every kind awaiting the
 * owner's yes. Repository-controlled strings carry markup, terminal escape
 * sequences and bidirectional overrides, which the page must show as text.
 */
import type { SetupPlan } from '../../src/setup-plan.ts';

/** Markup a repository could put in a file name. */
export const MARKUP_NAME = '<img src=x onerror="alert(1)">.yml';
/** Markup that would close the preview's block and start a script. */
export const SCRIPT_LABEL = '</pre><script>alert(2)</script>';
/** A terminal colour escape (ESC [ 31 m) and a C1 control sequence introducer. */
export const ESCAPED_LABEL = 'shop \u001b[31mred\u001b[0m and \u009b2J cleared';
/** A right-to-left override that would reorder what follows it. */
export const BIDI_LABEL = 'main\u202eselif\u202c branch';

export const SETUP_PLAN: SetupPlan = {
  version: 1,
  caller: 'owner',
  steps: [
    {
      id: 'prerequisites',
      title: 'the system, Git, Node, pnpm, Python 3 and the GitHub CLI',
      detected: {
        lines: [
          'macOS: 26.1',
          'git: 2.54.0',
          'node: 24.22.3 (meets .nvmrc 24.22.3)',
          'gh auth: logged in (scopes: repo, workflow)',
        ],
        facts: { system: { ok: true } },
      },
      questions: [],
      changes: [],
      previews: [],
      digest: null,
      approval: null,
    },
    {
      id: 'runtime',
      title: 'agent runtime (Paseo or standalone provider CLIs)',
      detected: {
        lines: ['paseo: 0.22.4, daemon running', 'claude: 2.1 (logged in)'],
        facts: {},
      },
      questions: [
        {
          id: 'runtime.kind',
          prompt: 'Which agent runtime runs the sessions?',
          kind: 'choice',
          options: [
            { value: 'paseo', label: 'Paseo, with its app and daemon' },
            { value: 'standalone', label: SCRIPT_LABEL },
          ],
          suggestion: 'paseo',
          reason: `Paseo is installed and its daemon runs ${ESCAPED_LABEL}`,
          open: true,
        },
        {
          id: 'runtime.token',
          prompt: 'The provider token for the standalone runtime',
          kind: 'text',
          secret: true,
          open: true,
        },
      ],
      changes: null,
      previews: null,
      digest: null,
      approval: {
        reason: 'starts paid sessions',
        digest: null,
        required: false,
        passkey: null,
      },
    },
    {
      id: 'github-settings',
      title: `GitHub labels, merge settings and the ruleset on ${BIDI_LABEL}`,
      detected: {
        lines: [
          `labels: 3 of 12 in place, one named ${MARKUP_NAME}`,
          `default branch ruleset: none on ${ESCAPED_LABEL}`,
        ],
        facts: {},
      },
      questions: [
        {
          id: 'github.labels',
          prompt: 'Which labels does the factory add?',
          kind: 'list',
          suggestion: ['type:task', 'blocked'],
          reason: 'The factory routes work by these two',
          open: false,
        },
      ],
      changes: [
        {
          kind: 'github',
          summary: 'add the label type:task',
          method: 'POST',
          path: 'repos/example/shop/labels',
          body: { name: 'type:task', color: '1D76DB' },
        },
        {
          kind: 'file',
          summary: 'write the project settings',
          path: `/var/factory/.config/crewmill/${MARKUP_NAME}`,
          content: `repo: example/shop\nnote: ${SCRIPT_LABEL}\n`,
          mode: 384,
        },
        {
          kind: 'repo-file',
          summary: 'commit the project file',
          repo: 'example/shop',
          branch: 'crewmill/onboarding',
          path: '.factory/project.yml',
          content: 'version: 1\n',
          message: `Add the project file ${ESCAPED_LABEL}`,
        },
        {
          kind: 'launchd',
          summary: 'load the collect job',
          label: 'io.github.crewmill.collect',
          plist:
            '<?xml version="1.0"?>\n<plist version="1.0"><dict/></plist>\n',
        },
        {
          kind: 'command',
          summary: 'install pnpm',
          command: 'brew',
          args: ['install', 'pnpm'],
          requireYes: true,
        },
        {
          kind: 'manual',
          summary: 'turn on the repository’s merge queue',
          url: 'https://github.com/example/shop/settings',
          instructions: [`Open the settings of ${BIDI_LABEL}`],
        },
      ],
      previews: [
        {
          heading:
            'GitHub POST repos/example/shop/labels: add the label type:task',
          detail: ['{', '  "name": "type:task",', '  "color": "1D76DB"', '}'],
        },
        {
          heading: `write /var/factory/.config/crewmill/${MARKUP_NAME} (mode 0600): write the project settings`,
          detail: ['+ repo: example/shop', `+ note: ${SCRIPT_LABEL}`],
        },
        {
          heading:
            'commit .factory/project.yml to example/shop branch crewmill/onboarding: commit the project file',
          detail: [
            `message: Add the project file ${ESCAPED_LABEL}`,
            '+ version: 1',
          ],
        },
        {
          heading:
            'load launchd agent io.github.crewmill.collect from /var/factory/Library/LaunchAgents/io.github.crewmill.collect.plist: load the collect job',
          detail: [
            '<?xml version="1.0"?>',
            '<plist version="1.0"><dict/></plist>',
          ],
        },
        {
          heading: 'run brew install pnpm (runs only with --yes): install pnpm',
          detail: [],
        },
        {
          heading: 'by hand: turn on the repository’s merge queue',
          detail: [
            'open https://github.com/example/shop/settings',
            `Open the settings of ${BIDI_LABEL}`,
          ],
        },
      ],
      digest: '0123456789abcdef',
      approval: {
        reason: 'changes GitHub repository settings',
        digest: '0123456789abcdef',
        required: true,
        passkey: null,
      },
    },
  ],
  answers: {
    repo: 'example/shop',
    'github.labels': ['type:task', 'blocked'],
  },
};
