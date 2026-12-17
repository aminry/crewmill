import { legacyInstallation } from './legacy-installation.ts';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import {
  FACTORY_CONFIG,
  FACTORY_HOME,
  CREWMILL_JOB_PREFIX,
} from './project-bootstrap.ts';
import {
  FACTORY,
  FACTORY_CI,
  FACTORY_PATHS,
  PLAN_ID,
  PRODUCT,
  RETIRED_JOBS,
  TASK_PROJECT,
} from './project.ts';

const root = resolve(import.meta.dirname, '../..');
// Join the search terms here so the boundary test does not flag itself.
const formerNames = [
  ['diagram', 'room'],
  ['diagram', ' room'],
  ['exca', 'lidraw'],
  ['exca', 'lifont'],
  ['excli', 'draw'],
  ['ca', 'lm'],
];
const productLiteral = new RegExp(
  formerNames.map((parts) => parts.join('')).join('|'),
  'i',
);

function sourceFiles(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        return /^(tests?|fixtures|__tests__|__fixtures__)$/.test(entry.name)
          ? []
          : sourceFiles(path);
      }
      return entry.isFile() && !/\.(?:test|spec)\.[^.]+$|\.md$/i.test(path)
        ? [path]
        : [];
    },
  );
}

test('factory sources keep product literals out of the code that runs a project', () => {
  const offenders: string[] = [];
  for (const path of [
    ...sourceFiles('scripts'),
    ...sourceFiles('.github'),
    'package.json',
    'vitest.config.ts',
    'eslint.config.js',
  ]) {
    const contents = readFileSync(join(root, path));
    if (contents.includes(0)) continue;
    contents
      .toString('utf8')
      .split('\n')
      .forEach((line, index) => {
        if (productLiteral.test(line)) offenders.push(`${path}:${index + 1}`);
      });
  }
  expect(offenders).toEqual([]);
});

test('shell entry points can load the reviewed project defaults', () => {
  const directory = join(root, 'scripts/factory');
  const output = execFileSync(
    'sh',
    [
      '-ec',
      [
        '. "$1/project-env.sh"',
        'load_factory_project "$1"',
        'printf "%s\\n" "$project_home"',
        'printf "%scollect\\n" "$project_jobs"',
        'printf "%s\\n" "$project_repo" "$project_program" "$project_config"',
        'printf "%s\\n" "$project_name" "$project_rules" "$project_areas"',
        'printf "%s\\n" "$project_factory_base" "$project_factory_ci" "$project_product_base"',
        'printf "%s\\n" "$project_team_doc" "$project_prefix" "$project_report_id" "$project_retired_jobs"',
      ].join('\n'),
      'project-env',
      directory,
    ],
    { encoding: 'utf8' },
  );
  const legacy =
    FACTORY_PATHS.home === legacyInstallation()?.home
      ? legacyInstallation()
      : undefined;
  expect(output.trimEnd().split('\n')).toEqual([
    legacy?.home ?? FACTORY_HOME,
    (legacy?.jobPrefix ?? CREWMILL_JOB_PREFIX) + 'collect',
    PRODUCT.repo,
    PRODUCT.programDir,
    (legacy?.configDir ?? FACTORY_CONFIG) + '/dashboard.json',
    PRODUCT.name,
    'AGENTS.md',
    'docs/agents/README.md',
    'main',
    'ci.yml',
    'main',
    PRODUCT.teamDoc,
    TASK_PROJECT.prefix,
    PLAN_ID.report,
    RETIRED_JOBS.join(' '),
  ]);
});

test('the factory merge policy requires the check published by its workflow', () => {
  const workflow: { jobs: { result: { name: string } } } = parse(
    readFileSync(join(root, '.github/workflows', FACTORY_CI), 'utf8'),
  );
  expect(FACTORY.requiredChecks.map((check) => check.name)).toEqual([
    workflow.jobs.result.name,
  ]);
});
