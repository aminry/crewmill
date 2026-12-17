/** Run the answer flow under one project's reviewed configuration. */
import { Answers } from './src/answers.ts';
import type { AnswerReply, AnswerRequest } from './src/project-answers.ts';
import { notifyDecision } from '../decision-notice.ts';
import { decisionsSinceTurn } from '../decision-context.ts';
import { factoryPaths } from '../log.ts';
import { readRoster } from '../product.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';
import { PRODUCT_REPO } from '../project.ts';
import { projectCheckout, projectHome, readRegistry } from '../projects.ts';
import { realRunner } from '../runner.ts';
import { rosterPath } from '../seat-state.ts';
import { current } from '../state.ts';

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
  paths,
  origin,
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

function projectStillEnabled(root: string) {
  const registry = readRegistry(root);
  const id = process.env.FACTORY_PROJECT_ID;
  if (!registry) return !id;
  const entry = registry.projects.find((one) => one.id === id);
  return (
    entry?.enabled &&
    entry.repo.toLowerCase() === repository &&
    projectHome(root, entry) === paths.root &&
    projectCheckout(root, entry) === PRODUCT_DIR
  );
}

process.on('message', ({ id, operation, body }: AnswerRequest) => {
  const reply: AnswerReply = { id, result: null };
  try {
    if (projectStillEnabled(installation)) {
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
