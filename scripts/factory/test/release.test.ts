import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { testTempDir } from '../../testing/temp-dir.ts';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(readFileSync('.github/workflows/release.yml', 'utf8'));
const { package: build, publish, tap } = workflow.jobs;
test('only a stable tag with successful main CI reaches the build', () => {
  expect(workflow.on).toEqual({
    release: { types: ['published'] },
    workflow_dispatch: null,
  });
  expect(workflow.concurrency).toBe('crewmill-release');
  expect(build.if).toBe(
    "github.ref_type == 'tag' && startsWith(github.ref_name, 'v') && !github.event.release.prerelease",
  );
  for (const check of [
    '.status == "completed"',
    '.conclusion == "success"',
    '.event == "push"',
    '.head_branch == "main"',
    '.path == ".github/workflows/ci.yml"',
    '.head_repository.full_name == env.GITHUB_REPOSITORY',
    'grep -Fx "$GITHUB_SHA"',
  ])
    expect(build.steps[0].run).toContain(check);
  expect(build.steps[1].with).toEqual({
    ref: '${{ github.sha }}',
    'persist-credentials': false,
  });
});

test('only protected publication has OIDC and the tap can retry independently', () => {
  expect(Object.keys(workflow.jobs)).toEqual(['package', 'publish', 'tap']);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(build.permissions).toEqual({ contents: 'read', actions: 'read' });
  expect(JSON.stringify(build)).not.toContain('secrets.');
  expect(publish.permissions).toEqual({
    contents: 'read',
    'id-token': 'write',
  });
  expect(tap.permissions).toEqual({ contents: 'read' });
  expect(publish.needs).toBe('package');
  expect(build.outputs.digest).toBe('${{ steps.build.outputs.digest }}');
  expect(publish.outputs.digest).toBe('${{ steps.publish.outputs.digest }}');
  expect(publish.outputs.formula).toBe('${{ steps.publish.outputs.formula }}');
  expect(tap.needs).toBe('publish');
  expect(JSON.stringify(publish)).not.toContain('secrets.');
  for (const job of [build, publish, tap]) {
    expect(job['runs-on']).toBe('ubuntu-24.04');
    expect(job['timeout-minutes']).toBeGreaterThan(0);
  }
  expect(publish.steps[1].with).toEqual({
    'node-version-file': '.nvmrc',
    'package-manager-cache': false,
  });
  expect(publish.steps.at(-1).run).toContain('npm publish --ignore-scripts');
  expect(tap.steps[0].env.DIGEST).toBe('${{ needs.publish.outputs.digest }}');
  expect(tap.steps[0].env.FORMULA).toBe('${{ needs.publish.outputs.formula }}');
  expect(tap.steps[0].run).toContain('select(.type == "file")');
  expect(tap.steps[0].run).toContain('.sha | select(test("^[a-f0-9]{40}$"))');
  expect(tap.steps[0].run).toContain("grep -F '(HTTP 404)' error || exit 1");
  for (const job of [publish, tap]) {
    expect(job.environment).toBe('release');
    expect(job.if).toBe(
      "github.event_name == 'release' && vars.PUBLISH_RELEASE == 'true'",
    );
  }
  expect(publish.steps[0]).toEqual(build.steps[1]);
  expect(publish.steps[1]).toEqual(build.steps[2]);
  expect(publish.steps.at(-1).run).toContain(
    'bash scripts/ci/release/build.sh',
  );
  expect(publish.steps.at(-1).run).toContain('sha256sum --check --strict');
  expect(publish.steps.at(-1).run).toContain('--provenance ./release.tgz');
  expect(tap.steps[0].env.GH_TOKEN).toBe('${{ secrets.TAP_TOKEN }}');
});

const digest = 'a'.repeat(64);
function validateTap(TAP: string, DIGEST = digest, checksum = digest) {
  const run = tap.steps[0].run.split('path=')[0];
  return spawnSync('bash', ['-eo', 'pipefail', '-c', run], {
    env: {
      ...process.env,
      TAP,
      DIGEST,
      FORMULA: Buffer.from('  sha256 "' + checksum + '"\n').toString('base64'),
    },
  }).status;
}

test('accepts a valid tap and matching checksum', () => {
  expect(validateTap('owner/homebrew-crewmill')).toBe(0);
});
test('rejects malformed digests even when the formula agrees', () => {
  expect(validateTap('owner/repo', 'bad', 'bad')).toBe(1);
});
test('rejects a formula for a different archive', () => {
  expect(validateTap('owner/repo', digest, 'b'.repeat(64))).toBe(1);
});

test.each(['a/..', 'a/.', 'a/b/c', 'a/b?', 'a/b#', 'a/b c', '../repo'])(
  'rejects tap %s before accessing GitHub',
  (name) => {
    expect(validateTap(name)).toBe(1);
  },
);

function fixture(version: string) {
  const cwd = testTempDir('release-');
  const manifest = join(cwd, 'package.json');
  writeFileSync(
    manifest,
    JSON.stringify({ name: 'crewmill', version, private: true }),
  );
  const env = {
    ...process.env,
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
  };
  function git(...args: string[]) {
    execFileSync('git', args, { cwd, env });
  }
  git('init', '-q');
  git('add', 'package.json');
  git(
    '-c',
    'user.name=Tester',
    '-c',
    'user.email=test@example.org',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture',
  );
  const out = join(cwd, 'dist');
  function pack(name = 'crewmill', tag = 'v' + version) {
    return spawnSync('bash', [resolve('scripts/ci/release/build.sh'), out], {
      cwd,
      encoding: 'utf8',
      env: { ...env, GITHUB_REF_NAME: tag, PACKAGE_NAME: name },
    });
  }
  return { manifest, out, pack };
}

test.each([
  ['1.2.3', 'invalid/name', 'v1.2.3', 'invalid package name'],
  ['1.2.3', 'crewmill', 'v1.2.4', 'tag mismatch'],
  ['1.2.3-beta', 'crewmill', 'v1.2.3-beta', 'invalid release version'],
  ['0.0.0', 'crewmill', 'v0.0.0', 'invalid release version'],
])('rejects %s %s %s before creating output', (version, name, tag, message) => {
  const { out, pack } = fixture(version);
  const result = pack(name, tag);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
  expect(existsSync(out)).toBe(false);
});

test('packs the committed scoped release and pins the exact archive', () => {
  const { manifest, out, pack } = fixture('1.2.3');
  writeFileSync(manifest, JSON.stringify({ private: true, version: '9.9.9' }));
  const result = pack('@scope/tool');
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(readFileSync(manifest, 'utf8')).private).toBe(true);
  const archive = join(out, 'release.tgz');
  const packed = JSON.parse(
    execFileSync('tar', ['-xOf', archive, 'package/package.json'], {
      encoding: 'utf8',
    }),
  );
  expect(packed.name).toBe('@scope/tool');
  expect(packed.version).toBe('1.2.3');
  expect(packed.private).toBeUndefined();
  const formula = readFileSync(join(out, 'crewmill.rb'), 'utf8');
  expect(formula).toContain(
    'https://registry.npmjs.org/@scope/tool/-/tool-1.2.3.tgz',
  );
  expect(formula).toContain(
    createHash('sha256').update(readFileSync(archive)).digest('hex'),
  );
  expect(pack().status).toBe(1);
});
