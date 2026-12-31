// The operator may order the reviewed entries available to each role.
import type { Entry } from './capacity.ts';
import type { ProjectFile } from './project-types.ts';

export const ANTIGRAVITY_CLAUDE = 'antigravity-claude';
export const ANTIGRAVITY_GEMINI = 'antigravity-gemini';
/** Google's Gemini CLI's own account, apart from Antigravity's Gemini pool. */
export const GEMINI_CLI = 'gemini';
/** The owner's accounts, each printed as limited or free. */
export const KNOWN_ACCOUNTS = [
  'claude',
  'codex',
  ANTIGRAVITY_CLAUDE,
  ANTIGRAVITY_GEMINI,
  GEMINI_CLI,
  'devin',
];

/** The quota account used by a Paseo provider and model. */
export function accountOf(provider: string, model: string | null): string {
  if (provider !== 'antigravity') return provider;
  if (model?.startsWith('claude-')) return ANTIGRAVITY_CLAUDE;
  if (model?.startsWith('gemini-')) return ANTIGRAVITY_GEMINI;
  return provider;
}

export const DEFAULTS = {
  provider: 'claude',
  model: 'claude-sonnet-5-6',
  thinking: 'high',
  mode: 'auto',
};

const codex = {
  provider: 'codex',
  thinking: 'high',
  mode: 'auto-review',
};
const neon = {
  provider: 'antigravity',
  model: 'gemini-4-neon',
  thinking: 'high',
  mode: 'full-access',
};

export const MODEL_ENTRIES = {
  sol: { ...codex, model: 'gpt-6.2-sol' },
  astra: { ...codex, model: 'gpt-6.2-astra' },
  neon,
  sonnet: DEFAULTS,
  opus: { ...DEFAULTS, model: 'claude-opus-5-6' },
  'antigravity-opus': { ...neon, model: 'claude-opus-5-5' },
} satisfies Record<string, Entry>;

export type ModelRoute = keyof typeof MODEL_ENTRIES;

function defaultRoutes(config: ProjectFile): Record<string, ModelRoute[]> {
  const { g5, g6 } = config.review.roles;
  return {
    [config.task.desk]: ['antigravity-opus', 'opus', 'astra', 'neon'],
    [g5.label]: ['opus', 'antigravity-opus', 'neon', 'astra'],
    [g6.label]: ['opus', 'antigravity-opus', 'neon'],
    ...Object.fromEntries(
      config.builderSeats.map(({ role }) => [
        role,
        ['opus', 'sonnet', 'sol', 'neon'],
      ]),
    ),
  };
}

export function modelRouteOrder(config: ProjectFile) {
  const defaults = defaultRoutes(config);
  const overrides = config.task.modelRoutes ?? {};
  for (const [role, routes] of Object.entries(overrides)) {
    if (
      !Object.hasOwn(defaults, role) ||
      routes.some((route) => !defaults[role]!.includes(route))
    )
      throw new Error(
        'project.task.modelRoutes contains a route outside the role’s reviewed choices',
      );
  }

  return Object.fromEntries(
    Object.entries(defaults).map(([role, routes]) => [
      role,
      Object.hasOwn(overrides, role) ? overrides[role]! : routes,
    ]),
  );
}

export function modelRoutes(config: ProjectFile) {
  return Object.fromEntries(
    Object.entries(modelRouteOrder(config)).map(([role, routes]) => [
      role,
      routes.map((route) => MODEL_ENTRIES[route]),
    ]),
  );
}
