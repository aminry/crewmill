// Tokens that must never reach the log, which every agent and the dashboard
// read. A false positive costs a rephrase; a false negative a rotated secret.
const SECRETS: [string, RegExp][] = [
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/],
  [
    'a Stripe key',
    /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|\bwhsec_\w{10,}/,
  ],
  ['a Slack token', /\bxox[abpors]-[A-Za-z0-9-]{10,}/],
  ['an AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a bearer credential', /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/i],
  ['a JSON Web Token', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\./],
  // Cloudflare API tokens: 40 URL-safe characters mixing cases and digits.
  // A commit SHA is lower-case hex, so it never matches.
  [
    'a Cloudflare API token',
    /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{0,39}[A-Z])(?=[A-Za-z0-9_-]{0,39}[a-z])(?=[A-Za-z0-9_-]{0,39}\d)[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])/,
  ],
  // The Cloudflare global API key: 37 hex digits.
  ['a Cloudflare global API key', /(?<![0-9a-f])[0-9a-f]{37}(?![0-9a-f])/],
  [
    'a credential assignment',
    /\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{8,}/i,
  ],
  // A command line's flag form, `--token value` (G6).
  [
    'a credential flag',
    /--(?:token|password|passwd|secret|api[_-]?key|auth)[= ]\S{8,}/i,
  ],
];

/** The kind of secret this text looks like it holds, if any, at any length. */
export function secretIn(text: string): string | undefined {
  return SECRETS.find(([, pattern]) => pattern.test(text))?.[0];
}
