// Relative times for the page's clock. These repeat `ago` and `until` in
// `src/format.ts`, which renders them first on the server;
// `test/format.test.ts` keeps the two in step.

const MINUTE = 60_000;

/** "now", "5 min ago", "2 h ago", "3 days ago" */
export function ago(iso, now) {
  const minutes = Math.round((now - Date.parse(iso)) / MINUTE);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** "in 15 min", "in 1 h 20 min", "due" */
export function until(iso, now) {
  const minutes = Math.round((Date.parse(iso) - now) / MINUTE);
  if (minutes <= 0) return 'due';
  if (minutes < 60) return `in ${minutes} min`;
  const rest = minutes % 60;
  return `in ${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`;
}
