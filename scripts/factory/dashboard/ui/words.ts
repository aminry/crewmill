// Words the server and the page both use for states.

export const STATE_WORDS: Record<string, string> = {
  open: 'open',
  ci: 'in CI',
  red: 'red',
  green: 'green',
  review: 'in review',
  changes: 'changes asked',
  approved: 'approved',
  ready: 'ready',
  'in-train': 'in a train',
  queued: 'queued',
  checking: 'in checks',
  checked: 'checked',
  blocked: 'blocked',
};

export const stateWord = (state: string) => STATE_WORDS[state] ?? state;
