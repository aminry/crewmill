// Fails a pull request whose commits carry an author or committer email that is
// not a GitHub noreply address, so a real address never lands in a public
// commit (docs/notes/going-public.md). GitHub's own web-flow committer and
// bots use noreply addresses too. The one other address allowed is the service
// committer Mergify signs its queue drafts' merge commits with, and only with
// Mergify's bot noreply address as author. GitHub's own merge queue commits
// each pull request of a group with its author's address and GitHub's
// web-flow committer, so a group passes exactly when every author's address
// is a noreply one, as the squash GitHub lands would carry it.
//
//   node scripts/ci/check-commit-identities.ts <base> <head>
//
// CI passes a pull request's base and head, or a merge group's base and head.
// It checks every commit reachable from <head> and not from <base>, and names
// a failing commit and field without echoing the address. It imports only Node
// built-ins, so it runs before any package is installed.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import process from 'node:process';

const NOREPLY =
  /^(?:\d+\+)?[A-Za-z0-9-]+(?:\[bot\])?@users\.noreply\.github\.com$/;
const GITHUB_WEB_FLOW = 'noreply@github.com';
// Mergify signs the merge commits of its queue drafts with this committer. It
// passes only with Mergify's bot noreply address as author, and matches
// exactly (case included): anything else fails closed.
const MERGIFY_AUTHOR = /^\d+\+mergify\[bot\]@users\.noreply\.github\.com$/;
const MERGIFY_SIGNER = 'commit-signer@mergify.com';

export function allowedEmail(email: string) {
  return email === GITHUB_WEB_FLOW || NOREPLY.test(email);
}

// Reads `%H%x00%ae%x00%ce%x00` records and fails closed: a record that does
// not start with a commit ID, or a count other than the commits in the range,
// is a finding, so no byte in an ident can hide a commit from the check.
export function identityFindings(log: string, expected: number) {
  const fields = log.split('\x00');
  if (fields.at(-1)?.trim() === '') fields.pop();
  if (fields.length % 3 !== 0) return ['a commit record could not be read'];
  const findings: string[] = [];
  let records = 0;
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const sha = fields[index]!.replace(/^\n/, '');
    const [author = '', committer = ''] = fields.slice(index + 1, index + 3);
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) {
      findings.push('a commit record could not be read');
      return findings;
    }
    records += 1;
    if (!allowedEmail(author))
      findings.push(`${sha}: author email is not a GitHub noreply address`);
    const queueSigned =
      MERGIFY_AUTHOR.test(author) && committer === MERGIFY_SIGNER;
    if (!queueSigned && !allowedEmail(committer))
      findings.push(`${sha}: committer email is not a GitHub noreply address`);
  }
  if (records !== expected)
    findings.push(
      `read ${records} commit records for ${expected} commits in the range`,
    );
  return findings;
}

function git(cwd: string, args: string[]) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function checkRange(base: string, head: string, cwd = process.cwd()) {
  const range = `${base}..${head}`;
  const expected = Number(
    git(cwd, ['rev-list', '--count', '--end-of-options', range]).trim(),
  );
  const log = git(cwd, [
    'log',
    '--no-mailmap',
    '--format=%H%x00%ae%x00%ce%x00',
    '--end-of-options',
    range,
  ]);
  return identityFindings(log, expected);
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error(
      'usage: node scripts/ci/check-commit-identities.ts <base> <head>',
    );
    process.exit(2);
  }
  const findings = checkRange(base, head);
  if (findings.length) {
    console.error(
      [
        ...findings,
        'Set user.email to your GitHub noreply address in this clone and rewrite these commits (docs/notes/going-public.md).',
      ].join('\n'),
    );
    process.exitCode = 1;
  } else {
    console.log('Commit identities check passed.');
  }
}
