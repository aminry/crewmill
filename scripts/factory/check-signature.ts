import { createHash } from 'node:crypto';
export const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex').slice(0, 16);

// Only a fixed vocabulary and a digest leave this boundary, even for step
// names. An exit status alone cannot distinguish unrelated errors.
export function signature(step: string, lines: string[]) {
  for (const raw of lines.slice(0, 100)) {
    if (typeof raw !== 'string') continue;
    const line = raw
      .slice(0, 1024)
      .replace(/\p{Cc}\[[\d;]*m/gu, '')
      .trim();
    const kind = /out of memory|heap limit|oomkilled/i.test(line)
      ? 'out-of-memory'
      : /no space left on device|enospc|disk full/i.test(line)
        ? 'disk-full'
        : /lost communication with the (?:hosted )?runner|runner lost communication/i.test(
              line,
            )
          ? 'runner-lost'
          : '';
    // Discard wrapper diagnostics before normalizing executable paths.
    // The command and its exit status give no cause for a shared failure.
    if (
      /^(?:##\[error\])?(?:error:?\s*)?(?:(?:ELIFECYCLE|the)\s+)?(?:process(?: ['"].*?['"])?|command|script|step|operation|job|action|run) (?:completed|failed|finished|exited|was terminated)(?: with| returning)? (?:an? )?(?:exit )?(?:code|status)[: ]*-?\d+(?:[.!]|:.*)?$/i.test(
        line.replace(/^.*?##\[error\]/i, ''),
      ) ||
      /^(?:##\[error\])?(?:the )?(?:operation|job|run|workflow|step) (?:was |is )?cancel(?:l)?ed[.!]?$/i.test(
        line,
      )
    )
      continue;
    if (kind) return kind + '-' + digest(step.slice(0, 160));
    const normalized = line
      .replace(/^(?:[0-9T:.Z-]+ )?##\[error\]/i, '')
      .replace(
        /\b\d{4}-\d\d-\d\d[T ][\d:.+-]+Z?|\b\d\d:\d\d:\d\d(?:\.\d+)?/g,
        '',
      )
      .replace(/(?:[A-Za-z]:)?[^\s:/\\]*[/\\][^\s:]*/g, '<path>')
      .replace(/\b(?:[a-f0-9]{7,64}|[a-f0-9-]{36})\b/gi, '#')
      .replace(
        /(?:\b(?:id|run|job|line|column|pid)[ :=#-]*\d+|:\d+(?::\d+)?|#\d+)/gi,
        '#',
      )
      .replace(/\s+/g, ' ')
      .trim();
    if (
      !normalized ||
      /^(?:error:?\s*)?(?:(?:process|command) )?(?:completed |failed |exited )?(?:with )?(?:exit )?(?:code|status)[: ]*\d+[.!]?$/i.test(
        normalized,
      ) ||
      /^(?:error:?\s*)?(?:process completed with |command failed with |returned )?(?:exit(?:ed)?(?: with)? (?:code|status)|status code)[: ]*\d+[.!]?$/i.test(
        normalized,
      )
    )
      continue;
    if (/[a-z]{3}/i.test(normalized))
      return (
        'error-' + digest(JSON.stringify([step.slice(0, 160), normalized]))
      );
  }
  return undefined;
}
