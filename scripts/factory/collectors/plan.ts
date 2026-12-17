// The plan collector (Design's schema review 3, G5 second pass 1): every task
// of the plans in docs/superpowers/plans, seeded as `next` (only when it has no
// state, so a claim is never undone), and `done` once landed pull requests name
// all of its criteria between them (proof.ts). A task whose proof main has since
// reverted goes back to `next`. The plan parser is the one `pnpm plan:check`
// uses.
import { PLAN_ID, PRODUCT } from '../project.ts';
import { productPath } from '../product.ts';
import { readPlans } from '../project-input.ts';
import type { Collector, Observation } from '../collect.ts';
import { landedPulls, proofOf } from '../proof.ts';
import { stamp } from '../schema.ts';

export const plan: Collector = {
  name: 'plan',
  collect({ state, env, now, run, paths }) {
    const directory = env.FACTORY_PLANS_DIR ?? productPath(PRODUCT.plansDir);
    const { pulls } = landedPulls(state, run, paths.root);
    const standing = pulls.filter((pull) => !pull.reverted);
    const observations: Observation[] = [];
    const plans = readPlans(directory);
    // Each wave's title from its milestones' (Design on #1428): "Wave 2a:
    // Foundations and revenue"; a wave split over two plans names both.
    const waveTitles = new Map<string, string[]>();
    for (const parsed of plans)
      for (const milestone of parsed.milestones)
        if (PLAN_ID.wave.test(milestone.code))
          waveTitles.set(milestone.code, [
            ...(waveTitles.get(milestone.code) ?? []),
            milestone.title,
          ]);
    for (const [wave, titles] of waveTitles)
      observations.push({
        subject: `wave:${wave}`,
        title: `Wave ${wave}: ${titles.join('; ')}`.slice(0, 200),
      });
    for (const parsed of plans)
      for (const milestone of parsed.milestones)
        for (const epic of milestone.epics)
          for (const task of epic.tasks) {
            // null clears a wave the task had (once: the next pass sees no
            // difference); undefined would be seen as a change on every pass.
            const wave = PLAN_ID.taskWave?.exec(task.id)?.[1] || null;
            const criteria = task.acceptance.map((criterion) => criterion.id);
            const observation: Observation = {
              subject: `task:${task.id}`,
              title: task.title.slice(0, 200),
              state: 'next',
              initialOnly: true,
              fields: {
                wave,
                epic: epic.key,
                // The epic's heading, for the dashboard (section 11).
                epic_title: epic.title.slice(0, 200),
                criteria,
              },
            };
            const before = state.subjects[`task:${task.id}`];
            const proof = proofOf(criteria, standing);
            if (proof) {
              if (before?.fields.reverted) observation.fields!.reverted = null;
              // The same landings never mark a task twice: someone who reopened
              // it is not overruled until another pull request lands for it.
              const marked =
                JSON.stringify(before?.fields.proved_by) ===
                JSON.stringify(proof.prs);
              if (before?.state === 'done')
                observation.fields!.proved_by = proof.prs;
              else if (!marked) {
                observation.state = 'done';
                observation.initialOnly = false;
                observation.fields = {
                  ...observation.fields,
                  proved_by: proof.prs,
                  pr: proof.completing.pr,
                  done_at: proof.completing.at || stamp(now),
                };
              }
            } else if (proofOf(criteria, pulls)) {
              // Proven only with landings main has reverted.
              observation.fields!.reverted = true;
              observation.fields!.proved_by = null;
              if (before?.state === 'done') {
                observation.initialOnly = false;
                observation.fields = {
                  ...observation.fields,
                  pr: null,
                  done_at: null,
                };
              }
            }
            observations.push(observation);
          }
    return { observations };
  },
};
