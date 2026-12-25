// The setup steps, in the order `crewmill setup` runs them and `crewmill
// doctor` reports them (docs/plans/easy-setup-and-runtimes.md, "The steps").
// A new step goes in its place in the plan's order; `state` checks a project
// that is already set up, so it stays after the steps that set one up.
import type { SetupStep } from './step.ts';
import { githubSettingsStep } from './steps/github-settings.ts';
import { jobsStep } from './steps/jobs.ts';
import { projectFileStep } from './steps/project-file.ts';
import { projectStep } from './steps/project.ts';
import { stateStep } from './steps/state.ts';

export const SETUP_STEPS: readonly SetupStep[] = [
  projectStep as SetupStep,
  projectFileStep as SetupStep,
  githubSettingsStep as SetupStep,
  jobsStep as SetupStep,
  stateStep as SetupStep,
];
