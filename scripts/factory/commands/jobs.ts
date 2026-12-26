import type { Command } from '../command-registry.ts';

export default {
  names: ['jobs'],
  usage: [
    "crewmill jobs list [--json]  every job the factory can install: its label, installer and arguments, core or optional, and whether it names the product checkout (--json: contract/jobs-list.schema.json, the stable list for a project's contract tests)",
  ],
  installation: true,
  async run(rest) {
    const { jobsCommand } = await import('../jobs-command.ts');
    return jobsCommand(rest);
  },
} satisfies Command;
