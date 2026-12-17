// The project's input command: the factory runs it from the reviewed checkout
// (`product.inputScript` in .factory/project.yml) and reads JSON from stdout.
//   plans <directory>       the plans in the directory, as milestones, epics
//                           and tasks with their acceptance criteria
//   guarded-paths <path>... true when a change to these paths needs the
//                           security review
//   staging-budget          null when the project has no staging budget
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case 'plans': {
    const [directory] = args;
    if (!directory || args.length !== 1)
      throw new Error('plans requires a directory');
    const plans = readdirSync(directory)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')));
    console.log(JSON.stringify(plans));
    break;
  }
  case 'guarded-paths': {
    console.log(
      JSON.stringify(
        args.some((path) =>
          /^(?:\.github\/|\.factory\/|scripts\/(?:ci|ops)\/)/.test(path),
        ),
      ),
    );
    break;
  }
  case 'staging-budget': {
    if (args.length) throw new Error('staging-budget takes no arguments');
    console.log(JSON.stringify(null));
    break;
  }
  default:
    throw new Error('Expected plans, guarded-paths or staging-budget');
}
