// How a train subject's id reads to a person. Its own module with no imports,
// so the dashboard's page bundles it without the rest of the landings code.

/** How a train subject's id reads to a person: `pr-N` and `qN` are no train. */
export function trainName(id: string): string {
  if (id.startsWith('pr-')) return `#${id.slice(3)}`;
  // A merge queue draft that is open, by its own pull request number.
  if (/^q\d+$/.test(id)) return `Queue #${id.slice(1)}`;
  return `Train ${id}`;
}
