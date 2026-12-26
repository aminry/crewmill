// The job installers' way to the scheduler (scheduler.ts), so no installer
// writes a property list or a unit file, or runs launchctl or systemctl:
//
//   scheduler-cli.ts install <label> (--every <seconds> | --keep-alive <seconds>) --log <file>
//       [--cwd <folder>] [--env NAME=value]... [--env-if-set NAME]... -- <program> [argument]...
//                                 write the job's definition and (re)load it
//   scheduler-cli.ts remove <label>...   unload each job and delete its definition
//   scheduler-cli.ts loaded <label>      exit 0 when the job is loaded, 1 when not
//   scheduler-cli.ts path <label>        the file that defines the job
//   scheduler-cli.ts kind                launchd or systemd
//   scheduler-cli.ts temp-dir            the temporary folder a job is given
//
// `--env-if-set NAME` passes this process's NAME on when it is set, as a
// named installation's FACTORY_INSTALLATION. The scheduler is this machine's
// (FACTORY_SCHEDULER names one), for the user in HOME.
import { isEntryPoint } from '../entry-point.ts';
import { realRunner } from '../runner.ts';
import {
  jobTempDir,
  localScheduler,
  type JobDefinition,
  type JobSchedule,
} from './index.ts';
import { lingers } from './systemd.ts';

const USAGE = `usage: scheduler-cli.ts install <label> (--every <seconds> | --keep-alive <seconds>) --log <file> [--cwd <folder>] [--env NAME=value]... [--env-if-set NAME]... -- <program> [argument]...
       scheduler-cli.ts remove <label>...
       scheduler-cli.ts loaded|path <label>
       scheduler-cli.ts kind|temp-dir`;

class Usage extends Error {}

function seconds(flag: string, value: string | undefined): number {
  if (value === undefined || !/^[1-9]\d*$/.test(value))
    throw new Usage(`${flag} takes a whole number of seconds`);
  return Number(value);
}

export function parseInstall(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): JobDefinition {
  const [label, ...rest] = args;
  if (!label || label.startsWith('-')) throw new Usage('install needs a label');
  let schedule: JobSchedule | undefined;
  let log: string | undefined;
  let workingDirectory: string | undefined;
  const vars: [string, string][] = [];
  let index = 0;
  for (; index < rest.length; index += 1) {
    const flag = rest[index]!;
    if (flag === '--') break;
    const value = rest[index + 1];
    index += 1;
    switch (flag) {
      case '--every':
      case '--keep-alive':
        if (schedule) throw new Usage('give one of --every and --keep-alive');
        schedule =
          flag === '--every'
            ? { every: seconds(flag, value) }
            : { keepAlive: { throttle: seconds(flag, value) } };
        break;
      case '--log':
        if (!value) throw new Usage('--log takes a file');
        log = value;
        break;
      case '--cwd':
        if (!value) throw new Usage('--cwd takes a folder');
        workingDirectory = value;
        break;
      case '--env': {
        const at = value?.indexOf('=') ?? -1;
        if (!value || at < 1) throw new Usage('--env takes NAME=value');
        vars.push([value.slice(0, at), value.slice(at + 1)]);
        break;
      }
      case '--env-if-set':
        if (!value) throw new Usage('--env-if-set takes a variable name');
        if (env[value]) vars.push([value, env[value]]);
        break;
      default:
        throw new Usage(`unknown option ${flag}`);
    }
  }
  const command = rest.slice(index + 1);
  if (rest[index] !== '--' || command.length === 0)
    throw new Usage('give the program after --');
  if (!schedule) throw new Usage('give --every or --keep-alive');
  if (!log) throw new Usage('give --log');
  return {
    label,
    command,
    schedule,
    env: vars,
    log,
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
  };
}

export function main(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  out: (text: string) => void = (text) => process.stdout.write(text),
  err: (text: string) => void = (text) => process.stderr.write(text),
): number {
  const [verb, ...rest] = args;
  try {
    const scheduler = localScheduler(realRunner, env);
    switch (verb) {
      case 'install': {
        const job = parseInstall(rest, env);
        scheduler.install(job);
        if (scheduler.kind === 'systemd') {
          const linger = lingers({
            run: realRunner,
            userHome: '',
            uid: process.getuid?.() ?? 0,
            env,
          });
          if (linger === false)
            err(
              `${job.label}: systemd stops your user units when you log out; run \`loginctl enable-linger\` to keep the factory's jobs running\n`,
            );
        }
        return 0;
      }
      case 'remove':
        if (rest.length === 0) throw new Usage('remove needs a label');
        for (const label of rest) scheduler.remove(label);
        return 0;
      case 'loaded':
        if (rest.length !== 1) throw new Usage('loaded takes one label');
        return scheduler.loaded(rest[0]!) ? 0 : 1;
      case 'path':
        if (rest.length !== 1) throw new Usage('path takes one label');
        out(`${scheduler.definitionPath(rest[0]!)}\n`);
        return 0;
      case 'kind':
        out(`${scheduler.kind}\n`);
        return 0;
      case 'temp-dir':
        out(`${jobTempDir(realRunner, scheduler.kind)}\n`);
        return 0;
      default:
        throw new Usage(verb ? `unknown command ${verb}` : 'give a command');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    err(`scheduler: ${message}\n`);
    if (error instanceof Usage) {
      err(`${USAGE}\n`);
      return 2;
    }
    return 1;
  }
}

if (isEntryPoint(import.meta.url))
  process.exitCode = main(process.argv.slice(2));
