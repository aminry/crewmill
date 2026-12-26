// A registry cap below a project's own session limits is said, not left to
// bind silently (cap-warnings.ts, issue 266): the warnings and the status
// report's lines.
import { describe, expect, test } from 'vitest';
import { capWarnings } from '../cap-warnings.ts';
import { REVIEW_SESSION_LIMITS, TASK_PROJECT } from '../project.ts';
import { statusLines } from '../status.ts';
import { input } from './status-fixture.ts';

const limits = { maxBuilderSessions: 8, reviewSessions: { g5: 2, g6: 1 } };

describe('the registry caps against the session limits', () => {
  test('a project cap below maxBuilderSessions names both values and the command that raises it', () => {
    expect(capWarnings('shop', limits, { project: 4 })).toEqual([
      "this project's cap in the installation registry is 4 builder sessions, below its maxBuilderSessions 8, so at most 4 builders run at once; raise it with `crewmill project cap shop 8`",
    ]);
  });

  test('an installation cap below the builder and review limits names what it counts and the sum', () => {
    expect(capWarnings('shop', limits, { installation: 10 })).toEqual([
      "the installation's cap is 10 builder and review sessions across all projects, below this project's maxBuilderSessions 8 plus its review session limits (G5 2, G6 1), 11 in all; raise it with `crewmill project cap 11`",
    ]);
  });

  test('both caps below give both lines, and an unknown id is a placeholder', () => {
    const lines = capWarnings(undefined, limits, {
      project: 2,
      installation: 3,
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('`crewmill project cap <id> 8`');
    expect(lines[1]).toContain('`crewmill project cap 11`');
  });

  test('caps that leave room, or no caps, give none', () => {
    expect(capWarnings('shop', limits, {})).toEqual([]);
    // The project's cap counts builder sessions only, so one equal to
    // maxBuilderSessions holds nothing back.
    expect(
      capWarnings('shop', limits, { project: 8, installation: 11 }),
    ).toEqual([]);
    expect(
      capWarnings('shop', limits, { project: 20, installation: 30 }),
    ).toEqual([]);
  });
});

describe('crewmill status', () => {
  const builders = TASK_PROJECT.maxBuilderSessions;
  const { g5, g6 } = REVIEW_SESSION_LIMITS;
  const capLines = (lines: string[]) =>
    lines.filter((line) => line.startsWith('Session cap: '));

  test('says each cap below the project limits, under the builder sessions line', () => {
    const lines = statusLines(
      input({
        sessionCaps: { project: builders - 1, installation: builders },
        projectId: 'shop',
      }),
    );
    expect(capLines(lines)).toEqual([
      `Session cap: this project's cap in the installation registry is ${builders - 1} builder sessions, below its maxBuilderSessions ${builders}, so at most ${builders - 1} builders run at once; raise it with \`crewmill project cap shop ${builders}\``,
      `Session cap: the installation's cap is ${builders} builder and review sessions across all projects, below this project's maxBuilderSessions ${builders} plus its review session limits (G5 ${g5}, G6 ${g6}), ${builders + g5 + g6} in all; raise it with \`crewmill project cap ${builders + g5 + g6}\``,
    ]);
    const at = lines.findIndex((line) => line.startsWith('Builder sessions: '));
    expect(lines[at + 1]).toBe(capLines(lines)[0]);
  });

  test('says nothing of caps that leave room, or of no registry', () => {
    expect(
      capLines(
        statusLines(
          input({
            sessionCaps: {
              project: builders,
              installation: builders + g5 + g6,
            },
            projectId: 'shop',
          }),
        ),
      ),
    ).toEqual([]);
    expect(capLines(statusLines(input()))).toEqual([]);
  });
});
