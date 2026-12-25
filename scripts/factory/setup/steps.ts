// The setup steps, in the order `crewmill setup` runs them and `crewmill
// doctor` reports them (docs/plans/easy-setup-and-runtimes.md, "The steps").
// A new step goes in its place in the plan's order; `state` checks a project
// that is already set up, so it stays after the steps that set one up.
import type { SetupStep } from './step.ts';
import { accountsStep } from './steps/accounts.ts';
import { firstWorkStep } from './steps/first-work.ts';
import { githubSettingsStep } from './steps/github-settings.ts';
import { jobsStep } from './steps/jobs.ts';
import { leadStep } from './steps/lead.ts';
import { mergeQueueStep } from './steps/merge-queue.ts';
import { prerequisitesStep } from './steps/prerequisites.ts';
import { projectFileStep } from './steps/project-file.ts';
import { projectStep } from './steps/project.ts';
import { runtimeStep } from './steps/runtime.ts';
import { stateStep } from './steps/state.ts';

export const SETUP_STEPS: readonly SetupStep[] = [
  prerequisitesStep as SetupStep,
  runtimeStep as SetupStep,
  accountsStep as SetupStep,
  projectStep as SetupStep,
  projectFileStep as SetupStep,
  githubSettingsStep as SetupStep,
  mergeQueueStep as SetupStep,
  jobsStep as SetupStep,
  leadStep as SetupStep,
  firstWorkStep as SetupStep,
  stateStep as SetupStep,
];
