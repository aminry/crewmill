import { writeSync } from 'node:fs';

// Only numeric aggregates are printed. Arguments and command output may
// contain private data and must stay out of the timing report.
export const tickProfileEnabled = process.env.FACTORY_TICK_PROFILE === '1';
export const tickAccountingEnabled =
  process.env.FACTORY_TICK_ACCOUNTING === '1';
let commandMetricsEnabled = tickProfileEnabled;

/** Count runner commands inside a lane child process without setting env vars hooks can read. */
export function enableTickCommandMetrics() {
  commandMetricsEnabled = true;
}

export function tickCommandMetricsEnabled() {
  return commandMetricsEnabled;
}

/** Descriptor 3 belongs to the scheduled caller, separate from logs. */
export function writeTickAccounting(kind: 'start' | 'gh', value: number) {
  if (tickAccountingEnabled) writeSync(3, `${kind} ${value}\n`);
}

export function readTickAccounting(text: string) {
  let started: number | undefined;
  let githubCommands = 0;
  for (const line of text.trim().split('\n').filter(Boolean)) {
    const match = /^(start|gh) (\d{1,16})$/.exec(line);
    const value = Number(match?.[2]);
    if (!Number.isSafeInteger(value))
      throw new Error('invalid tick accounting record');
    if (match?.[1] === 'start') {
      if (started !== undefined) throw new Error('duplicate collect start');
      started = value;
    } else {
      githubCommands += value;
      if (!Number.isSafeInteger(githubCommands))
        throw new Error('invalid tick accounting total');
    }
  }
  return { started, githubCommands };
}

const metrics = {
  commands: 0,
  githubCommands: 0,
  githubApiPages: 0,
  githubUnexpanded: 0,
  lockAttempts: 0,
  contendedLocks: 0,
  lockMs: 0,
};

export function noteCommand(
  command: string,
  args: string[],
  result: { code: number; stdout: string },
) {
  metrics.commands++;
  if (command !== 'gh') return;
  metrics.githubCommands++;
  if (args[0] !== 'api') {
    // Higher-level commands can make several API requests internally.
    metrics.githubUnexpanded++;
    return;
  }
  if (!args.includes('--paginate')) {
    metrics.githubApiPages++;
    return;
  }
  // gh --slurp returns one array entry per fetched page. The JSON is
  // inspected only for its outer length, never printed or retained.
  const filtered = args.some((arg) =>
    /^(?:--jq|--template|-q|-t)(?:=|$)/.test(arg),
  );
  if (
    result.code === 0 &&
    result.stdout.length <= 2_000_000 &&
    args.includes('--slurp') &&
    !filtered
  ) {
    try {
      const pages: unknown = JSON.parse(result.stdout);
      if (Array.isArray(pages) && pages.length) {
        metrics.githubApiPages += pages.length;
        return;
      }
    } catch {
      // A failed or non-JSON pagination has an unknown request count.
    }
  }
  metrics.githubUnexpanded++;
}

export function noteLock(elapsedMs: number, contended: boolean) {
  metrics.lockAttempts++;
  if (contended) metrics.contendedLocks++;
  metrics.lockMs += elapsedMs;
}

export function tickMetrics() {
  return { ...metrics };
}

export function mergeTickMetrics(other: ReturnType<typeof tickMetrics>) {
  metrics.commands += other.commands;
  metrics.githubCommands += other.githubCommands;
  metrics.githubApiPages += other.githubApiPages;
  metrics.githubUnexpanded += other.githubUnexpanded;
  metrics.lockAttempts += other.lockAttempts;
  metrics.contendedLocks += other.contendedLocks;
  metrics.lockMs += other.lockMs;
}

export function tickMetricsLine() {
  return `tick profile command: ${metrics.commands} commands, ${metrics.githubCommands} gh commands, ${metrics.githubApiPages} counted gh api requests, ${metrics.githubUnexpanded} gh commands with unexpanded requests, ${metrics.lockAttempts} lock acquisitions attempted, ${metrics.contendedLocks} contended, ${Math.round(metrics.lockMs)} ms acquiring locks`;
}
