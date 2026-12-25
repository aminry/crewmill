// Text a terminal shows as it is: setup's detections and previews, and the
// session output `crewmill chat` follows, hold text that collaborators and
// models choose, which could otherwise carry escape sequences that hide or
// rewrite what a person reads.

/**
 * Characters a terminal acts on rather than shows: the C0 controls but tab
 * (escape sequences, carriage return, newline), DEL, the C1 controls (CSI
 * among them), the line separators and the bidirectional overrides and
 * isolates, which reorder what is shown.
 */
const UNPRINTABLE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

/** A line as text: each character a terminal would act on, as a `\u` escape. */
export function printable(line: string) {
  return line.replace(UNPRINTABLE, (char) =>
    char === '\t'
      ? char
      : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}
