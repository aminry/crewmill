// The crewmill-task command. An installation can serve several projects, and a
// process serves one, so the project is chosen before the implementation (and
// with it any project's settings) is loaded: see project-select.ts. The verbs
// are described at the top of task-main.ts.
import './project-bootstrap.ts';
import { isEntryPoint } from './entry-point.ts';
import { routeToProject } from './project-select.ts';

if (isEntryPoint(import.meta.url)) {
  const routed = await routeToProject(process.argv.slice(2));
  if ('code' in routed) {
    process.exitCode = routed.code;
  } else {
    const { run } = await import('./task-main.ts');
    process.exitCode = run(routed.argv, {
      env: process.env,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  }
}
