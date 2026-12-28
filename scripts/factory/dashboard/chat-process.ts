/** Run the chat page's reads and sends under one project's reviewed configuration. */
import { Chat } from './src/chat.ts';
import type { ChatReply, ChatRequest } from './src/project-chat.ts';
import { factoryPaths } from '../log.ts';
import { goals, type GoalQuery, type GoalDeps } from './src/goals.ts';
import { taskStore } from '../task-store/index.ts';
import { current } from '../state.ts';
import { medianCost, readTaskCosts } from '../task-runner.ts';
import { PROJECT_CONFIG, PRODUCT_REPO } from '../project.ts';
import { projectStillEnabled } from './project-enabled.ts';
import { realRunner } from '../runner.ts';

const [, , repository, origin] = process.argv;
const installation = process.env.FACTORY_INSTALLATION_HOME;
if (!process.send || !installation || repository !== PRODUCT_REPO.toLowerCase())
  throw new Error(
    'The dashboard chat process needs its project and an IPC channel.',
  );

const paths = factoryPaths();
const projectGoals: GoalDeps = {
  run: realRunner,
  store: taskStore(realRunner, { repo: PRODUCT_REPO }),
  roles: [...new Set(PROJECT_CONFIG.builderSeats.map((seat) => seat.label))],
  get median() {
    return medianCost(readTaskCosts(paths.root));
  },
  askState: (slug) => current(paths).subjects['ask:' + slug]?.state ?? null,
};
const chat = new Chat({
  goals: projectGoals,
  paths,
  env: process.env,
  run: realRunner,
  repository,
  ...(origin ? { origin } : {}),
});

process.on('message', ({ id, operation, body }: ChatRequest) => {
  const reply: ChatReply = { id, result: null };
  try {
    if (projectStillEnabled(installation, repository, paths)) {
      if (operation === 'goals')
        reply.result = goals(projectGoals, body as GoalQuery);
      if (operation === 'view') {
        const { role, session } = body as { role: string; session?: string };
        reply.result = chat.view(role, session);
      }
      if (operation === 'challenge') reply.result = chat.issueChallenge(body);
      if (operation === 'send') reply.result = chat.submit(body);
    }
  } catch {
    // The HTTP process reports this failure without exposing local state.
  }
  if (process.connected) process.send!(reply);
});
process.once('disconnect', () => process.exit(0));
