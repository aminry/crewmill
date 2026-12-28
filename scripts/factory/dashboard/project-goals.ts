import { taskStore } from '../task-store/index.ts';
import { current } from '../state.ts';
import { medianCost, readTaskCosts } from '../task-runner.ts';
import { PROJECT_CONFIG, PRODUCT_REPO } from '../project.ts';
import { realRunner } from '../runner.ts';
import type { GoalDeps } from './src/goals.ts';
import type { factoryPaths } from '../log.ts';
export function projectGoals(paths: ReturnType<typeof factoryPaths>): GoalDeps {
  return {
    run: realRunner,
    store: taskStore(realRunner, { repo: PRODUCT_REPO }),
    roles: [...new Set(PROJECT_CONFIG.builderSeats.map((seat) => seat.label))],
    get median() {
      return medianCost(readTaskCosts(paths.root));
    },
    askState: (slug) => current(paths).subjects['ask:' + slug]?.state ?? null,
  };
}
