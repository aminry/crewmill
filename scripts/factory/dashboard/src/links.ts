/** A workflow run's id: a positive whole number, as a number or digits. */
function runId(run: unknown): number | undefined {
  const id =
    typeof run === 'number'
      ? run
      : typeof run === 'string' && /^[1-9]\d{0,15}$/.test(run)
        ? Number(run)
        : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** A run's page on GitHub, when the repository is known. */
export function runUrl(repository: string | undefined, run: unknown) {
  const id = runId(run);
  return repository && id
    ? { url: `https://github.com/${repository}/actions/runs/${id}`, id }
    : undefined;
}

/** An owner/name repository, with no `.` or `..` segment. */
export function validRepository(repository: string | undefined) {
  return repository &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) &&
    !repository.split('/').some((part) => part === '.' || part === '..')
    ? repository
    : undefined;
}
