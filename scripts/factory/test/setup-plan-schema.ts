// The `crewmill setup --plan --json` schema (setup/plan.schema.json), for the
// tests that check the output against it.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect } from 'vitest';

const require = createRequire(import.meta.url);

export const PLAN_SCHEMA = JSON.parse(
  readFileSync(new URL('../setup/plan.schema.json', import.meta.url), 'utf8'),
) as Record<string, unknown> & {
  $defs: { change: { oneOf: { properties: { kind: { const: string } } }[] } };
};

/** The plan schema's validator, compiled strictly. */
export function planValidator() {
  const { default: Ajv2020 } =
    require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js');
  return new Ajv2020({ strict: true, allErrors: true }).compile(PLAN_SCHEMA);
}

/** Expects one `--plan --json` output to follow the schema, naming each error. */
export function expectPlanSchema(plan: unknown) {
  const validate = planValidator();
  const valid = validate(plan);
  expect(validate.errors ?? []).toEqual([]);
  expect(valid).toBe(true);
}
