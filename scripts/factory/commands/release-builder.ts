import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['release-builder'],
  usage: [
    'crewmill release-builder <session-id> --reason <text> [--accept-loss]  the lead only: release an idle builder on an unreachable host',
  ],
  async run(rest) {
    const { isCurrentLeadSession } = await import('../lead-check.ts');
    const { readRoster, programDirectory } = await import('../product.ts');
    const { rosterPath } = await import('../seat-state.ts');
    const { realRunner } = await import('../runner.ts');
    const { runtimeFor } = await import('../runtime/index.ts');
    const { sharedRoot } = await import('../log.ts');
    const { PRODUCT, TASK_PROJECT } = await import('../project.ts');
    const { isBuilderRole } = await import('../builders.ts');
    const { claimedIssue, labelledTask } = await import('../task-runner.ts');
    const { releaseArchivedClaim } = await import('../task-idle.ts');
    const { current } = await import('../state.ts');
    const { SESSION_ID } = await import('../runtime/standalone/store.ts');
    const paths = await commandPaths();
    const [id, flag, reason, accept] = rest;
    if (
      !id ||
      !SESSION_ID.test(id) ||
      flag !== '--reason' ||
      !reason?.trim() ||
      /[\r\n]/.test(reason) ||
      rest.length > 4 ||
      (accept !== undefined && accept !== '--accept-loss')
    )
      return 2;
    if (
      !isCurrentLeadSession(
        process.env,
        readRoster(rosterPath(paths.root))?.lead,
      )
    )
      throw Error('only the current lead can release a builder');
    const runtime = runtimeFor(realRunner, { root: sharedRoot(paths) });
    const builder = runtime
      .list({ includeArchived: true })
      .find((one) => one.id === id);
    const role = builder?.labels?.role;
    const issue =
      builder &&
      role &&
      (claimedIssue(current(paths), role, id)?.id ?? labelledTask(builder));
    if (
      !builder ||
      !issue ||
      !role ||
      !isBuilderRole(role) ||
      builder.labels?.team !== TASK_PROJECT.team ||
      !runtime.releaseBuilder
    )
      throw Error('expected a builder of this project');
    const out = (line: string) => process.stdout.write(line + '\n');
    if (!builder.released)
      runtime.releaseBuilder(
        id,
        reason,
        !!accept,
        PRODUCT.base,
        (branch) => {
          const result = realRunner('gh', [
            'api',
            'repos/' +
              PRODUCT.repo +
              '/git/ref/heads/' +
              branch.split('/').map(encodeURIComponent).join('/'),
            '--jq',
            '.object.sha',
          ]);
          const head = result.stdout.trim();
          return !result.code && /^[a-f0-9]{40}$/.test(head) ? head : undefined;
        },
        out,
      );
    const result = releaseArchivedClaim(
      {
        paths,
        program: programDirectory() ?? paths.root,
        run: realRunner,
        now: () => new Date(),
        out,
      },
      role,
      id,
      issue,
    );
    if (!result.written && result.refused)
      throw Error(
        'Archived ' +
          id +
          ' but could not release the claim on issue #' +
          issue +
          ': ' +
          result.reason +
          '. Retry the same command.',
      );
    out(
      `Released ${id} on issue #${issue}: ${builder.released?.reason ?? reason}`,
    );
    return 0;
  },
} satisfies Command;
