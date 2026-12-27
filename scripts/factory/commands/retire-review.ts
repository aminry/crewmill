import type { Command } from '../command-registry.ts';

export default {
  names: ['retire-review'],
  usage: [
    'crewmill retire-review <session-id>  the lead or owner: archive an idle review session of a retired repository',
  ],
  async run(rest) {
    const { leadOrOwner } = await import('../lead-check.ts');
    const { readRoster } = await import('../product.ts');
    const { rosterPath } = await import('../seat-state.ts');
    const { UUID } = await import('../review-request.ts');
    const { realRunner } = await import('../runner.ts');
    const { runtimeFor } = await import('../runtime/index.ts');
    const { factoryPaths, sharedRoot } = await import('../log.ts');
    const { retireReviewSession } = await import('../retired-reviews.ts');
    const paths = factoryPaths();
    const [id] = rest;
    if (!id || rest.length !== 1 || !UUID.test(id)) {
      process.stderr.write('usage: crewmill retire-review <session-id>\n');
      return 2;
    }
    if (
      !leadOrOwner(process.env, () => readRoster(rosterPath(paths.root))?.lead)
    ) {
      process.stderr.write('Use the owner shell or current lead session\n');
      return 1;
    }
    const result = retireReviewSession(
      paths,
      id,
      runtimeFor(realRunner, { root: sharedRoot(paths) }),
    );
    process.stdout.write(`${result} ${id}\n`);
    return 0;
  },
} satisfies Command;
