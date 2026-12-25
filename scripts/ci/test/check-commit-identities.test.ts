import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  allowedEmail,
  checkRange,
  identityFindings,
} from '../check-commit-identities.ts';

const script = resolve(import.meta.dirname, '../check-commit-identities.ts');

test('allows GitHub noreply addresses and the web-flow committer only', () => {
  for (const email of [
    '6414758+aminry@users.noreply.github.com',
    'aminry@users.noreply.github.com',
    '37929162+mergify[bot]@users.noreply.github.com',
    '41898282+github-actions[bot]@users.noreply.github.com',
    'noreply@github.com',
  ])
    assert.equal(allowedEmail(email), true, email);
  for (const email of [
    'person@example.com',
    'aminry@users.noreply.github.com.example.com',
    'a b@users.noreply.github.com',
    ['x@noreply', 'github', 'com'].join('.'),
    '',
  ])
    assert.equal(allowedEmail(email), false, email);
});

function repository() {
  const cwd = testTempDir('commit-identities-');
  const git = (env: Record<string, string>, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'commit.gpgSign=false', ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', ...env },
    }).trim();
  const commit = (author: string, committer: string, file: string) => {
    writeFileSync(join(cwd, file), file);
    git({}, 'add', file);
    git(
      {
        GIT_AUTHOR_NAME: 'Author',
        GIT_AUTHOR_EMAIL: author,
        GIT_COMMITTER_NAME: 'Committer',
        GIT_COMMITTER_EMAIL: committer,
      },
      'commit',
      '-qm',
      file,
    );
    return git({}, 'rev-parse', 'HEAD');
  };
  git({}, 'init', '-q');
  return { cwd, commit };
}

test('names each commit and field outside the list, without echoing the address', () => {
  const { cwd, commit } = repository();
  const noreply = '1+someone@users.noreply.github.com';
  const base = commit('base@example.com', 'base@example.com', 'base');
  const good = commit(noreply, 'noreply@github.com', 'good');
  const badAuthor = commit('person@example.com', noreply, 'author');
  const badCommitter = commit(noreply, 'person@example.com', 'committer');
  assert.deepEqual(checkRange(good, good, cwd), []);
  assert.deepEqual(checkRange(base, good, cwd), []);
  assert.deepEqual(
    checkRange(base, badCommitter, cwd).sort(),
    [
      `${badAuthor}: author email is not a GitHub noreply address`,
      `${badCommitter}: committer email is not a GitHub noreply address`,
    ].sort(),
  );
  const cli = spawnSync(process.execPath, [script, base, badCommitter], {
    cwd,
    encoding: 'utf8',
  });
  assert.equal(cli.status, 1);
  assert.doesNotMatch(cli.stderr, /person@example\.com/);
  assert.match(cli.stderr, new RegExp(`${badAuthor}: author email`));
  const passed = spawnSync(process.execPath, [script, base, good], {
    cwd,
    encoding: 'utf8',
  });
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(spawnSync(process.execPath, [script], { cwd }).status, 2);
});

test('fails closed on an ident byte that could split a record', () => {
  const { cwd, commit } = repository();
  const noreply = '1+someone@users.noreply.github.com';
  const base = commit(noreply, noreply, 'base');
  const run = (args: string[], input?: string) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      input,
    }).trim();
  const tree = run(['rev-parse', 'HEAD^{tree}']);
  const real = ['person', 'example', 'com'].join('.').replace('.', '@');
  // An ident carrying the old record separator and a control character.
  const crafted = run(
    ['hash-object', '-t', 'commit', '-w', '--stdin'],
    [
      `tree ${tree}`,
      `parent ${base}`,
      `author Person <person\x1e${real}> 0 +0000`,
      `committer Person <${real}> 0 +0000`,
      '',
      'Crafted',
      '',
    ].join('\n'),
  );
  assert.deepEqual(
    checkRange(base, crafted, cwd).sort(),
    [
      `${crafted}: author email is not a GitHub noreply address`,
      `${crafted}: committer email is not a GitHub noreply address`,
    ].sort(),
  );
  const cli = spawnSync(process.execPath, [script, base, crafted], {
    cwd,
    encoding: 'utf8',
  });
  assert.equal(cli.status, 1);
  assert.equal(allowedEmail(`a\x1e${noreply}`), false);
  assert.equal(allowedEmail(`${noreply}\n`), false);

  // A record that does not start with a commit ID, a short record or a count
  // other than the range's is a finding, never a pass.
  const sha = 'a'.repeat(40);
  const good = `${sha}\x00${noreply}\x00${noreply}\x00\n`;
  assert.deepEqual(identityFindings(good, 1), []);
  assert.deepEqual(identityFindings(good, 2), [
    'read 1 commit records for 2 commits in the range',
  ]);
  assert.deepEqual(identityFindings('', 1), [
    'read 0 commit records for 1 commits in the range',
  ]);
  assert.deepEqual(
    identityFindings(`${sha}\x00${noreply}\x00extra\x00${noreply}\x00\n`, 1),
    ['a commit record could not be read'],
  );
  assert.deepEqual(identityFindings(`${sha}\x00${noreply}\x00`, 1), [
    'a commit record could not be read',
  ]);
  assert.deepEqual(
    identityFindings(`${noreply}\x00${sha}\x00${noreply}\x00\n`, 1),
    ['a commit record could not be read'],
  );
});

test('a merge queue draft commit Mergify signs passes, and the signer alone does not', () => {
  const sha = 'b'.repeat(40);
  const bot = '37929162+mergify[bot]@users.noreply.github.com';
  const signer = 'commit-signer@mergify.com';
  const person = '6414758+someone@users.noreply.github.com';
  assert.deepEqual(
    identityFindings(`${sha}\x00${bot}\x00${signer}\x00\n`, 1),
    [],
  );
  assert.deepEqual(
    identityFindings(`${sha}\x00${person}\x00${signer}\x00\n`, 1),
    [`${sha}: committer email is not a GitHub noreply address`],
  );
  assert.deepEqual(
    identityFindings(`${sha}\x00${signer}\x00${signer}\x00\n`, 1),
    [
      `${sha}: author email is not a GitHub noreply address`,
      `${sha}: committer email is not a GitHub noreply address`,
    ],
  );
  for (const other of [
    ['someone@mergify', 'com'].join('.'),
    'Commit-Signer@mergify.com',
  ])
    assert.deepEqual(
      identityFindings(`${sha}\x00${bot}\x00${other}\x00\n`, 1),
      [`${sha}: committer email is not a GitHub noreply address`],
    );
  assert.equal(allowedEmail(signer), false);
});

test("GitHub's merge queue group passes when every pull request's author has a noreply address", () => {
  const { cwd, commit } = repository();
  // As GitHub's queue commits a group (a recorded queue landing): the pull
  // request's author, and GitHub's web-flow committer.
  const first = '47158642+someone@users.noreply.github.com';
  const second = '6414758+another@users.noreply.github.com';
  const web = 'noreply@github.com';
  const base = commit(first, web, 'base');
  commit(first, web, 'pr-11');
  const group = commit(second, web, 'pr-12');
  assert.deepEqual(checkRange(base, group, cwd), []);
  const leaky = commit(['person', 'example.com'].join('@'), web, 'pr-13');
  assert.deepEqual(checkRange(base, leaky, cwd), [
    `${leaky}: author email is not a GitHub noreply address`,
  ]);
});

test('CI checks a merge group with its own base and head', () => {
  const workflow = readFileSync(
    resolve(import.meta.dirname, '../../../.github/workflows/ci.yml'),
    'utf8',
  );
  assert.match(workflow, /^on:\n(?: {2}.*\n|\s*#.*\n)*? {2}merge_group:\n/m);
  const step = workflow.slice(
    workflow.indexOf('- name: Check commit author and committer emails'),
  );
  const [condition, base, head] = [
    /if: (.*)/.exec(step)?.[1],
    /BASE_SHA: (.*)/.exec(step)?.[1],
    /HEAD_SHA: (.*)/.exec(step)?.[1],
  ];
  assert.match(String(condition), /github\.event_name == 'merge_group'/);
  assert.match(String(base), /github\.event\.merge_group\.base_sha/);
  assert.match(String(head), /github\.event\.merge_group\.head_sha/);
});
