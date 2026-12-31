import { createHash } from 'node:crypto';
export const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex').slice(0, 16);

// Only a fixed vocabulary and a digest leave this boundary, even for step
// names. An exit status alone cannot distinguish unrelated errors.
export interface Diagnostic {
  message: string;
  path?: string;
  title?: string;
}

// The annotation path is relative to the checkout. Hosted runner workspaces
// repeat the repository name. Unknown absolute roots cannot establish a file.
function relative(file: string | undefined) {
  if (typeof file !== 'string' || /[a-z][a-z0-9+.-]*:\/\//i.test(file)) return;
  const path = file
    .slice(0, 1024)
    .replaceAll('\\', '/')
    .replace(/^(?:[a-z]:)?\/(?:.*\/)?(?:_work|work|a)\/([^/]+)\/\1\//i, '')
    .replace(/^\.\//, '')
    .replace(/[:(]\d+(?:[:,]\d+)?\)?$/, '');
  if (
    !path ||
    path === '.github' ||
    /^(?:[a-z]:|\/|~\/)|(?:^|\/)(?:\.\.?|_temp)(?:\/|$)/i.test(path)
  )
    return;
  return path;
}
function stable(text: string) {
  return text
    .replace(/\b\d{4}-\d\d-\d\d[T ][\d:.+-]+Z?|\b\d\d:\d\d:\d\d(?:\.\d+)?/g, '')
    .replace(/(?:[A-Za-z]:)?[^\s:/\\]*[/\\][^\s:]*/g, '<path>')
    .replace(/\b(?:[a-f0-9]{7,64}|[a-f0-9-]{36})\b/gi, '#')
    .replace(
      /(?:\b(?:id|run|job|line|column|pid)[ :=#-]*\d+|:\d+(?::\d+)?|#\d+)/gi,
      '#',
    )
    .replace(/\s+/g, ' ')
    .trim();
}
// Runner names are assigned per job and may contain spaces.
const lostRunner =
  /^the (?:self-)?hosted runner: .+? lost communication with the server\b/i;

// Keep the prefix as part of the match. The same words at the end
// of an assertion or a FAIL title describe what the test was checking.
const memoryDiagnostic =
  /^(?:worker terminated due to reaching memory limit: JS heap out of memory|fatal error: (?:runtime: out of memory|(?:CALL_AND_RETRY_LAST|MarkCompactCollector: young object promotion failed) Allocation failed - JavaScript heap out of memory))[.!]?$/i;
const writeFailure =
  /^(?:write [^\r\n]+|System\.IO\.IOException): no space left on device[.!]?$/i;

// Only error records are diagnostics. Runner metadata and successful
// test titles often contain filenames, numbers or words like "disk full".
export function errorLines(text: string) {
  return text
    .slice(-65536)
    .split('\n')
    .slice(text.length > 65536 && text.at(-65537) !== '\n' ? 1 : 0)
    .map((line) =>
      line
        .slice(0, 1024)
        .replace(/\p{Cc}\[[\d;]*m/gu, '')
        .trim()
        .replace(
          /^(?:\d{4}-\d\d-\d\d[T ][\d:.+-]+Z?|\d\d:\d\d:\d\d(?:\.\d+)?)\s+/,
          '',
        ),
    )
    .filter(
      (line) =>
        memoryDiagnostic.test(line) ||
        writeFailure.test(line) ||
        lostRunner.test(line) ||
        /^(?:##\[error\]|FAIL\s)/.test(line) ||
        /^(?:fatal error:|out of memory\b|oomkilled\b|enospc\b|disk full\b|no space left on device\b|runner lost communication\b|lost communication with the (?:hosted )?runner\b)/i.test(
          line,
        ),
    )
    .slice(-20);
}
export function signature(step: string, lines: (string | Diagnostic)[]) {
  let fallback: string | undefined;
  for (const item of lines.slice(0, 100)) {
    const raw = typeof item === 'string' ? item : item?.message;
    if (typeof raw !== 'string') continue;
    const line = raw
      .slice(0, 1024)
      .replace(/\p{Cc}\[[\d;]*m/gu, '')
      .trim()
      .replace(
        /^(?:\d{4}-\d\d-\d\d[T ][\d:.+-]+Z?\s+|\d\d:\d\d:\d\d(?:\.\d+)?\s+)?(?:##\[error\])?/i,
        '',
      )
      .trim();
    if (
      /^(?:error:?\s*)?(?:\S+\s+){0,10}(?:failed|exited|finished|completed)(?: with| returning)? (?:an? )?(?:exit )?(?:code|status)[: ]*-?\d+(?:[.!]|:.*)?$/i.test(
        line,
      ) &&
      /^(?:error:?\s*)?(?:(?:ELIFECYCLE|the)\s+)?(?:command|process|docker|script|step|job|operation|action|run)\b/i.test(
        line,
      )
    )
      continue;
    // An assertion can quote these diagnostics and a failed test can
    // name them. Use only known diagnostic forms for a named cause.
    const cause = line.replace(/^(?:fatal )?error:\s*/i, '');
    const kind =
      memoryDiagnostic.test(line) ||
      /^(?:out of memory|heap limit|oomkilled|(?:reached|ineffective mark-compacts near) heap limit|(?:allocation failed - )?javascript heap out of memory)\b/i.test(
        cause,
      )
        ? 'out-of-memory'
        : writeFailure.test(line) ||
            /^(?:no space left on device|enospc|disk full)\b/i.test(cause)
          ? 'disk-full'
          : lostRunner.test(cause) ||
              /^(?:lost communication with the (?:hosted )?runner|runner lost communication)\b/i.test(
                cause,
              )
            ? 'runner-lost'
            : '';
    // Discard wrapper diagnostics before normalizing executable paths.
    // The command and its exit status give no cause for a shared failure.
    if (
      /^(?:error:?\s*)?(?:(?:ELIFECYCLE|the)\s+)?(?:docker )?(?:process(?: ['"].*?['"])?|command|script|step|operation|job|action|run)(?: (?:'[^']*'|"[^"]*"|\S+))? (?:completed|failed|finished|exited|was terminated)(?: with| returning)? (?:an? )?(?:exit )?(?:code|status)[: ]*-?\d+(?:[.!]|:.*)?$/i.test(
        line,
      ) ||
      /^(?:the )?(?:operation|job|run|workflow|step) (?:was |is )?cancel(?:l)?ed[.!]?$/i.test(
        line,
      )
    )
      continue;
    if (kind) return kind + '-' + digest(step.slice(0, 160));
    const note = typeof item === 'string' ? undefined : item;
    const file =
      relative(note?.path) ??
      relative(
        /(?:^|\s)([^\s()]+\.[a-z][\w.-]{0,15})(?:[:(]\d+|[\s)]|$)/i.exec(
          line,
        )?.[1],
      );
    // Capture explicit test names without treating a generic message or an
    // error number as a title. Locations never enter storage in plaintext.
    const named =
      note?.title ??
      /\b(?:test|spec|case)\s+(?:name:\s*)?['"]([^'"]{1,256})['"]/i.exec(
        line,
      )?.[1];
    const title =
      typeof named === 'string' &&
      !/^(?:error|failure|failed|warning|test failed|[a-z]{1,6}\d+)$/i.test(
        named.trim(),
      )
        ? stable(named.slice(0, 256))
        : undefined;
    if (!file && !title) continue;
    const code = /\b[A-Z]{1,6}\d{3,6}\b/.exec(line)?.[0];
    const normalized = stable(line);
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
      fallback ??=
        'error-' +
        digest(
          JSON.stringify([step.slice(0, 160), file, title, code, normalized]),
        );
  }
  return fallback;
}
