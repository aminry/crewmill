import type { Command } from '../command-registry.ts';

export default {
  names: ['project'],
  usage: [
    'crewmill --project <id> <command>...',
    'crewmill project list [--json]',
    'crewmill project add <id> <owner/repo> [--home <path>] [--max-sessions <n>] [--disabled]',
    'crewmill project remove <id>',
    'crewmill project order <id>...',
    'crewmill project enable <id> | disable <id>',
    "crewmill project cap [<id>] <n>|off   the installation's cap (builder and review sessions of all projects) or one project's (its builder sessions); warns when a cap is below a project's maxBuilderSessions (plus its review session limits for the installation's)",
    'crewmill project each -- <command>...',
  ],
  installation: true,
  async run(rest) {
    const { projectCommand } = await import('../project-command.ts');
    return projectCommand(rest);
  },
} satisfies Command;
