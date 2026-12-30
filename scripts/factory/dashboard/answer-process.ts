import { projectGoals } from './project-goals.ts';
import { currentGoalAsk } from './src/goals.ts';
/** Run the answer flow under one project's reviewed configuration. */
import { Answers } from './src/answers.ts';
import type { AnswerReply, AnswerRequest } from './src/project-answers.ts';
import { notifyDecision } from '../decision-notice.ts';
import { decisionsSinceTurn } from '../decision-context.ts';
import { factoryPaths } from '../log.ts';
import { readRoster } from '../product.ts';
import { PRODUCT_REPO } from '../project.ts';
import { projectStillEnabled } from './project-enabled.ts';
import { realRunner } from '../runner.ts';
import { rosterPath } from '../seat-state.ts';
import { current, ownerProjectFor } from '../state.ts';

const [, , origin, repository] = process.argv;
const installation = process.env.FACTORY_INSTALLATION_HOME;
if (
  !process.send ||
  !installation ||
  !origin ||
  repository !== PRODUCT_REPO.toLowerCase()
)
  throw new Error(
    'The dashboard answer process needs its project and an IPC channel.',
  );

const paths = factoryPaths();
const answers = new Answers({
  project: ownerProjectFor(paths, installation),
  paths,
  origin,
  currentGoal: (slug, question) =>
    currentGoalAsk(projectGoals(paths), slug, question),
  notifyResolved: (ask, event) =>
    notifyDecision(
      {
        roster: readRoster(rosterPath(paths.root)),
        run: realRunner,
        env: process.env,
        out: (line) => console.log(line),
        deskContext: (askId) =>
          decisionsSinceTurn(realRunner, askId, () => current(paths)),
      },
      ask,
      event,
    ),
});

process.on('message', ({ id, operation, body }: AnswerRequest) => {
  const reply: AnswerReply = { id, result: null };
  try {
    if (projectStillEnabled(installation, repository, paths)) {
      if (operation === 'prepare') reply.result = answers.prepare(body);
      if (operation === 'commit') reply.result = answers.commit(body);
      if (operation === 'challenge')
        reply.result = answers.issueChallenge(body);
      if (operation === 'answer') reply.result = answers.submitAnswer(body);
    }
  } catch {
    // The HTTP process reports this failure without exposing local state.
  }
  if (process.connected) process.send!(reply);
});
process.once('disconnect', () => process.exit(0));
