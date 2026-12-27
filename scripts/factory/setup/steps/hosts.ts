import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { readInstallationSettings } from '../../runtime/settings.ts';
import { commandNames, installationName } from '../../installation.ts';
import { checkHost } from '../../host-install.ts';
import {
  performAll,
  type SetupStep,
  type SetupContext,
  type Change,
} from '../step.ts';

function inspect(context: SetupContext) {
  const { home, env } = context;
  const hosts = home ? readInstallationSettings(home).hosts : [];
  const checks = hosts.map((host) => ({
    name: host.name,
    ssh: host.ssh,
    ...checkHost(home, host, env),
  }));
  const relay = join(home || '', 'app/scripts/factory/relay/install.sh');
  const cli = commandNames(installationName(env)).cli;
  return {
    lines: checks.length
      ? checks.flatMap((c) => c.lines)
      : ['no remote hosts configured'],
    facts: {
      checks,
      relay,
      cli,
      available: !!checks.length && existsSync(relay),
    },
  };
}

export const hostsStep: SetupStep<ReturnType<typeof inspect>['facts']> = {
  id: 'hosts',
  title: 'remote runners and relay',
  approval: 'installs remote runner jobs and the relay',
  async detect(context) {
    return inspect(context);
  },
  questions: () => [],
  plan({ facts }) {
    const changes: Change[] = [];
    if (
      facts.available &&
      facts.checks.some(
        (c) => c.install || ('relayMissing' in c && c.relayMissing),
      )
    ) {
      changes.push({
        kind: 'command',
        command: 'bash',
        args: [facts.relay, 'on'],
        summary: 'install the command relay job and SSH forwards',
        requireYes: true,
      });
    }
    for (const check of facts.checks)
      if (check.install)
        changes.push({
          kind: 'command',
          command: facts.cli,
          args: ['hosts', 'install', check.name],
          summary:
            'install the runner release, clients and user job on ' +
            check.name +
            ' (' +
            check.ssh +
            ')',
          requireYes: true,
        });
    return changes;
  },
  apply: performAll,
  async verify(context) {
    const { lines, facts } = inspect(context);
    if (!facts.checks.length) return [{ name: 'hosts', ok: true, lines }];
    return facts.checks.map(({ name, ok, lines }) => ({
      name: 'host ' + name,
      ok,
      lines,
      ...(ok
        ? {}
        : { fix: 'follow the host instructions and repeat crewmill doctor' }),
    }));
  },
};
