// The setup steps, in the order `crewmill setup` runs them and `crewmill
// doctor` reports them (docs/plans/easy-setup-and-runtimes.md, "The steps").
// A new step goes in its place in the plan's order. `installation` runs
// `install.sh`, which reads the project file from the product's default
// branch, so it follows `project-file`, and the steps that load the project
// from the installation's product checkout (`accounts` and after) follow it.
// launchd runs the task runner's first dry pass as soon as `jobs` loads it,
// and that pass needs the seated lead and the seat state, so `jobs` follows
// `lead` (and `first-work`, which lists the issues the pass would start).
// `state` checks a project that is already set up, so it stays after the
// steps that set one up, and `verify`, which reads that first pass, ends the
// run.
import type { SetupStep } from './step.ts';
import { accountsStep } from './steps/accounts.ts';
import { firstWorkStep } from './steps/first-work.ts';
import { githubSettingsStep } from './steps/github-settings.ts';
import { installationStep } from './steps/installation.ts';
import { jobsStep } from './steps/jobs.ts';
import { leadStep } from './steps/lead.ts';
import { mergeQueueStep } from './steps/merge-queue.ts';
import { prerequisitesStep } from './steps/prerequisites.ts';
import { projectFileStep } from './steps/project-file.ts';
import { projectStep } from './steps/project.ts';
import { hostsStep } from './steps/hosts.ts';
import { runtimeStep } from './steps/runtime.ts';
import { stateStep } from './steps/state.ts';
import { verifyStep } from './steps/verify.ts';

export const SETUP_STEPS: readonly SetupStep[] = [
  prerequisitesStep as SetupStep,
  runtimeStep as SetupStep,
  hostsStep as SetupStep,
  projectStep as SetupStep,
  projectFileStep as SetupStep,
  installationStep as SetupStep,
  accountsStep as SetupStep,
  githubSettingsStep as SetupStep,
  mergeQueueStep as SetupStep,
  leadStep as SetupStep,
  firstWorkStep as SetupStep,
  jobsStep as SetupStep,
  stateStep as SetupStep,
  verifyStep as SetupStep,
];
