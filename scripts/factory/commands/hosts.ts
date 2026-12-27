import type { Command } from '../command-registry.ts';

export default {
  names: ['hosts'],
  usage: [
    'crewmill hosts install <name>   install or upgrade a remote runner and report the manual steps',
    'crewmill hosts trust <name> <SHA256:fingerprint>   pin a verified SSH host key',
    "crewmill hosts [list] [--json]  the hosts sessions may run on: this installation's own (local) and each remote host installation-settings.json lists, with its turn cap, roles, providers and limits (changes nothing)",
  ],
  installation: true,
  async run(rest) {
    const { hostsCommand } = await import('../hosts-command.ts');
    return hostsCommand(rest);
  },
} satisfies Command;
