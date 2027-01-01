import { describe, expect, test } from 'vitest';
import { takeProjectFlag } from '../project-select.ts';
import {
  CREDENTIAL,
  decide,
  fileArguments,
  graphqlOperations,
  LANDING,
  type RelayCommand,
  type RelaySession,
} from '../relay/policy.ts';

const builder: RelaySession = {
  kind: 'builder',
  role: 'backend-a',
  branch: 'backend-a/issue-7-20261226-1200',
};
const review: RelaySession = { kind: 'review', role: 'g5' };

const refusal = (
  command: RelayCommand,
  args: string[],
  session = builder,
  files?: Parameters<typeof decide>[3],
) => {
  const decision = decide(command, args, session, files);
  return decision.ok ? null : decision.reason;
};

const allowed = (
  command: RelayCommand,
  args: string[],
  session = builder,
  files?: Parameters<typeof decide>[3],
) => {
  const decision = decide(command, args, session, files);
  if (!decision.ok) throw Error(`refused: ${decision.reason}`);
  return decision.args;
};

const query = (text: string) => ['api', 'graphql', '-f', `query=${text}`];

describe('gh', () => {
  test.each([
    [['auth', 'token'], CREDENTIAL],
    [['auth', 'status', '--show-token'], CREDENTIAL],
    [['auth', 'refresh', '-s', 'admin:public_key'], CREDENTIAL],
    [['ssh-key', 'add', 'key.pub'], CREDENTIAL],
    [['gpg-key', 'add', 'key.asc'], CREDENTIAL],
    [['repo', 'deploy-key', 'add', 'key.pub', '--allow-write'], CREDENTIAL],
    [['secret', 'set', 'TOKEN', '--body', 'x'], CREDENTIAL],
    [['pr', 'merge', '12', '--squash'], LANDING],
    [['pr', 'create', '--fill'], /crewmill-task pr-open/],
    [['pr', 'status'], /not the session's/],
    [['pr', 'checkout', '12'], /git relay/],
    [['run', 'watch', '123'], /factory notice/],
    [['extension', 'install', 'owner/gh-x'], /code of their own/],
    [['workflow', 'run', 'ci.yml'], /not on the relay's allow-list/],
    [['release', 'create', 'v1'], /not on the relay's allow-list/],
    [
      ['repo', 'delete', 'owner/repo', '--yes'],
      /not on the relay's allow-list/,
    ],
  ])('refuses gh %j with the reason', (args, reason) => {
    expect(refusal('gh', args)).toMatch(reason);
  });

  test.each([
    // Writes that make a lasting credential, through the REST API.
    ['POST', 'repos/owner/repo/keys'],
    ['POST', 'repos/owner/repo/hooks'],
    ['PUT', 'repos/owner/repo/collaborators/someone'],
    ['PUT', 'repos/owner/repo/actions/secrets/TOKEN'],
    ['POST', 'user/keys'],
    ['POST', 'user/gpg_keys'],
    ['POST', 'repos/owner/repo/actions/runners/registration-token'],
    ['POST', 'app/installations/1/access_tokens'],
    ['POST', 'repos/owner/repo/invitations'],
    // And reads of the same places.
    ['GET', 'repos/owner/repo/actions/secrets'],
    ['GET', 'repos/owner/repo/hooks'],
    // A segment in another case.
    ['GET', 'repos/owner/repo/Keys'],
    ['POST', 'user/GPG_KEYS'],
  ])('refuses gh api %s %s as a credential call', (method, path) => {
    expect(
      refusal('gh', ['api', '-X', method, path, '-f', 'title=x']),
    ).toContain(CREDENTIAL);
  });

  test('desk search stays local', () => {
    for (const session of [builder, review])
      expect(
        refusal('crewmill', ['decision-search', 'shipping'], session),
      ).toBeTruthy();
  });

  test('refuses an escape in a gh api path, which GitHub would decode past the segment checks', () => {
    for (const path of [
      'repos/owner/repo/key%73',
      'repos/owner/repo/actions/secret%73',
      'repos/owner/repo/%2e%2e/%2e%2e/user/keys',
      'repos/owner/repo%2Fhooks',
    ])
      expect(refusal('gh', ['api', path]), path).toMatch(
        /takes a path on the API/,
      );
    // An escape in the query string is a value, not a path.
    expect(
      refusal('gh', ['api', 'search/issues?q=is%3Apr+repo%3Ao%2Fr']),
    ).toBeNull();
  });

  test("refuses an option off a form's allow-list, and combined short options", () => {
    expect(refusal('gh', ['pr', 'view', '12', '--web'])).toBe(
      '--web is not on the allow-list of gh pr view',
    );
    expect(refusal('gh', ['pr', 'view', '12', '-w'])).toBe(
      '-w is not on the allow-list of gh pr view',
    );
    expect(refusal('gh', ['api', '--hostname', 'evil.example', 'user'])).toBe(
      '--hostname is not on the allow-list of gh api',
    );
    expect(refusal('gh', ['api', '-XPOST', 'repos/o/r/issues'])).toMatch(
      /give each of gh api's short options apart/,
    );
    expect(refusal('gh', ['pr', 'list', '--paginate=true'])).toBe(
      '--paginate is not on the allow-list of gh pr list',
    );
  });

  test('refuses a field read from a path, and headers but Accept', () => {
    expect(
      refusal('gh', [
        'api',
        'repos/o/r/issues/1/comments',
        '-F',
        'body=@notes.md',
      ]),
    ).toMatch(/reads no field from a file/);
    expect(
      refusal('gh', ['api', 'repos/o/r/issues/1/comments', '--field=body=@-']),
    ).toMatch(/reads no field from a file/);
    expect(
      refusal('gh', ['api', 'repos/o/r', '-H', 'Authorization: token x']),
    ).toMatch(/only Accept/);
    expect(
      allowed('gh', [
        'api',
        '-H',
        'Accept: application/vnd.github.diff',
        'repos/o/r/pulls/1',
      ]),
    ).toContain('repos/o/r/pulls/1');
  });

  test('serves reads and only the listed writes, writes for builders only', () => {
    allowed('gh', ['api', 'repos/{owner}/{repo}/pulls?state=open'], review);
    allowed('gh', ['api', '/repos/o/r/issues/comments/9'], review);
    expect(refusal('gh', ['api', 'orgs/o/members'])).toMatch(
      /not on the relay's allow-list of reads/,
    );
    expect(refusal('gh', ['api', 'https://example.com/x'])).toMatch(
      /a path on the API/,
    );
    expect(refusal('gh', ['api', 'repos/o/r/../../user'])).toMatch(
      /a path on the API/,
    );
    allowed('gh', ['api', 'repos/o/r/issues/4/comments', '-f', 'body=done']);
    expect(
      refusal(
        'gh',
        ['api', 'repos/o/r/issues/4/comments', '-f', 'body=x'],
        review,
      ),
    ).toMatch(/not for a review session/);
    // gh posts when a field is given: a merge is a PUT off the list.
    expect(
      refusal('gh', ['api', '-X', 'PUT', 'repos/o/r/pulls/4/merge']),
    ).toMatch(/not on the relay's allow-list of writes/);
    expect(refusal('gh', ['api', 'repos/o/r/git/refs', '-f', 'ref=x'])).toMatch(
      /POST repos\/o\/r\/git\/refs is not on the relay's allow-list of writes/,
    );
  });

  test('serves GraphQL queries and only the listed mutations', () => {
    allowed('gh', query('{ viewer { login } }'), review);
    allowed(
      'gh',
      query(
        'query($n: Int!) { repository(owner: "o", name: "r") { pullRequest(number: $n) { title } } }',
      ),
      review,
    );
    allowed(
      'gh',
      query(
        'mutation { markPullRequestReadyForReview(input: {pullRequestId: "x"}) { clientMutationId } }',
      ),
    );
    expect(
      refusal(
        'gh',
        query(
          'mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }',
        ),
      ),
    ).toBe(
      "the GraphQL mutation mergePullRequest is not on the relay's allow-list",
    );
    // An alias does not hide the field, nor a second one beside a listed one.
    expect(
      refusal(
        'gh',
        query(
          'mutation { ok: addComment(input: {}) { clientMutationId } x: createDeployKey(input: {}) { clientMutationId } }',
        ),
      ),
    ).toMatch(/createDeployKey is not on/);
    expect(
      refusal(
        'gh',
        query(
          'query { viewer { login } } mutation M { deleteRepository(input: {}) { clientMutationId } }',
        ),
      ),
    ).toMatch(/deleteRepository is not on/);
    // A keyword inside a string or a comment is no operation.
    allowed(
      'gh',
      query(
        '# mutation { deleteRepository }\n{ search(query: "mutation { x }", type: ISSUE, first: 1) { issueCount } }',
      ),
      review,
    );
    expect(
      refusal(
        'gh',
        query(
          'mutation { ...F } fragment F on Mutation { deleteRepository(input: {}) { clientMutationId } }',
        ),
      ),
    ).toMatch(/fields come from a fragment/);
    expect(refusal('gh', query('subscription { x }'))).toMatch(
      /no subscription/,
    );
    expect(
      refusal(
        'gh',
        query('mutation { addComment(input: {}) { clientMutationId } }'),
        review,
      ),
    ).toMatch(/not for a review session/);
    // A JSON body could name its query twice, so the query comes as a field.
    const body = Buffer.from(JSON.stringify({ query: '{ viewer { login } }' }));
    expect(
      refusal(
        'gh',
        ['api', 'graphql', '--input', 'q.json'],
        builder,
        () => body,
      ),
    ).toMatch(/not --input/);
    // gh sends -f before -F, so GitHub runs the last query: only one is taken.
    const mutation =
      'query=mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }';
    for (const args of [
      ['api', 'graphql', '-F', mutation, '-f', 'query={ viewer { login } }'],
      ['api', 'graphql', '-f', 'query={ viewer { login } }', '-f', mutation],
      ['api', 'graphql', '-f', 'query[]=x', '-f', 'query={ a }'],
    ])
      expect(refusal('gh', args, review), args.join(' ')).toBe(
        'gh api graphql takes one query field',
      );
    expect(refusal('gh', ['api', 'graphql', '-f', 'query[x]=y'])).toMatch(
      /takes the query whole/,
    );
    // An escaped triple quote and a fourth quote inside a block string: the
    // block string goes on, so the mutation after it is read.
    expect(
      refusal(
        'gh',
        query(
          'query { a(x: """\\"""" """ ) } mutation { deleteRepository(input: {}) { clientMutationId } } # """ ) }',
        ),
        review,
      ),
    ).toBe('gh api graphql mutations are not for a review session');
  });

  test('graphqlOperations reads every operation and refuses what it cannot read', () => {
    expect(
      graphqlOperations(
        'mutation A { a: addComment(input: {body: "}"}) { x } b: c }',
      ),
    ).toEqual([{ type: 'mutation', fields: ['addComment', 'c'] }]);
    expect(graphqlOperations('{ a } query { b }')).toEqual([
      { type: 'query', fields: [] },
      { type: 'query', fields: [] },
    ]);
    expect(graphqlOperations('mutation { a(x: """ } """) { b } }')).toEqual([
      { type: 'mutation', fields: ['a'] },
    ]);
    // \""" is four characters of a block string, and the quote after it too.
    expect(
      graphqlOperations('query { a(x: """\\"""" """) } mutation { d }'),
    ).toEqual([
      { type: 'query', fields: [] },
      { type: 'mutation', fields: ['d'] },
    ]);
    expect(typeof graphqlOperations('mutation { a(')).toBe('string');
    expect(typeof graphqlOperations('"unterminated')).toBe('string');
    expect(typeof graphqlOperations('')).toBe('string');
  });

  test("adds the session's branch to the forms that would infer it", () => {
    expect(allowed('gh', ['pr', 'view', '--json', 'state'])).toEqual([
      'pr',
      'view',
      '--json',
      'state',
      builder.branch,
    ]);
    expect(allowed('gh', ['pr', 'checks'])).toEqual([
      'pr',
      'checks',
      builder.branch,
    ]);
    expect(allowed('gh', ['pr', 'diff', '--name-only'])).toEqual([
      'pr',
      'diff',
      '--name-only',
      builder.branch,
    ]);
    // One that names its pull request keeps it.
    expect(allowed('gh', ['pr', 'view', '12'])).toEqual(['pr', 'view', '12']);
    expect(refusal('gh', ['pr', 'view'], review)).toMatch(
      /names no branch, so gh pr view must name its pull request/,
    );
  });

  test('refuses --jq that reads the environment and a --repo with a host', () => {
    expect(
      refusal('gh', ['pr', 'view', '1', '--json', 'x', '--jq', '$ENV']),
    ).toMatch(/environment/);
    expect(refusal('gh', ['pr', 'view', '1', '--jq', 'env.GH_TOKEN'])).toMatch(
      /environment/,
    );
    expect(refusal('gh', ['pr', 'view', '1', '-R', 'ghe.example/o/r'])).toMatch(
      /owner\/name/,
    );
  });
});

describe('crewmill and crewmill-task', () => {
  test('refuses --project and --installation anywhere, as the project router takes them from anywhere', () => {
    const smuggled: [RelayCommand, string[], RelaySession][] = [
      [
        'crewmill-task',
        ['note', 'pr:4', 'text', '--title', '--project=other', '--note', 'x'],
        builder,
      ],
      [
        'crewmill-task',
        ['list', '--kind', '--project=other', '--state', 'open'],
        review,
      ],
      ['crewmill-task', ['claim', '7', '--project', 'other'], builder],
      ['crewmill', ['status', '--project', 'other'], builder],
      ['crewmill', ['send', 'lead', 'hi', '--project=other'], builder],
    ];
    for (const [command, args, session] of smuggled) {
      // What crewmill and crewmill-task do with it before their own parser runs.
      expect(takeProjectFlag(args).flag, args.join(' ')).toBe('other');
      expect(refusal(command, args, session), args.join(' ')).toMatch(
        /session's own project/,
      );
    }
    for (const command of ['crewmill', 'crewmill-task'] as const)
      expect(
        refusal(command, ['status', '--installation=other'], builder),
      ).toMatch(/own installation/);
    // A message that only mentions the option is a message.
    expect(refusal('crewmill', ['send', 'lead', 'use --project x'])).toBeNull();
  });

  test('refuses the landing commands, fork-release and another project', () => {
    for (const verb of [
      'factory-merge',
      'landed',
      'land-as-is',
      'queue',
      'requeue',
    ])
      expect(refusal('crewmill', [verb, '--write'])).toBe(LANDING);
    expect(
      refusal('crewmill', ['fork-release', 'o/r#1', '--head', 'a'.repeat(40)]),
    ).toMatch(/fork-release is the lead's/);
    expect(refusal('crewmill', ['--project', 'other', 'status'])).toMatch(
      /session's own project/,
    );
    expect(refusal('crewmill', ['--installation', 'other', 'status'])).toMatch(
      /own installation/,
    );
    expect(refusal('crewmill', ['contract', 'local'])).toMatch(
      /committed head/,
    );
    expect(refusal('crewmill', ['roster', '--write'])).toBe(
      '--write is not on the allow-list of crewmill roster',
    );
    expect(refusal('crewmill', ['review', 'o/r#1', '--extra-round'])).toBe(
      '--extra-round is not on the allow-list of crewmill review',
    );
    expect(refusal('crewmill-task', ['release', '7', '--force'])).toBe(
      '--force is not on the allow-list of crewmill-task release',
    );
    expect(
      refusal('crewmill-task', ['adopt', 'pr:4', '--to', 'backend-b']),
    ).toBe('--to is not on the allow-list of crewmill-task adopt');
  });

  test('a builder posts no verdict, and a review only as its own gate', () => {
    const verdict = (as: string) => [
      'verdict',
      'o/r#1',
      '--as',
      as,
      'APPROVE',
      '--body-file',
      'v.md',
    ];
    expect(refusal('crewmill', verdict('g6'))).toBe(
      'crewmill verdict is not for a builder session',
    );
    expect(refusal('crewmill', verdict('g6'), review)).toBe(
      'a g5 review posts its verdict only --as g5',
    );
    allowed('crewmill', verdict('g5'), review);
    expect(refusal('crewmill-task', ['claim', '7'], review)).toBe(
      'crewmill-task claim is not for a review session',
    );
  });

  test('reads each line as its own parser does', () => {
    // parseArgs would read a value that starts with - as an option.
    expect(
      refusal('crewmill', ['review', 'o/r#1', '--head', '--extra-round']),
    ).toBe("--head's value must not start with -");
    expect(refusal('crewmill', ['review', 'o/r#1', '--head=abc'])).toMatch(
      /--name value, not --name=value/,
    );
    // task-main takes the next word as the value, whatever it is.
    expect(
      allowed('crewmill-task', ['note', 'pr:4', 'text', '--title', '--force']),
    ).toEqual(['note', 'pr:4', 'text', '--title', '--force']);
    expect(refusal('crewmill-task', ['note', 'pr:4', '-x'])).toBe(
      '-x is not on the allow-list of crewmill-task note',
    );
    expect(refusal('crewmill-task', ['note', 'pr:4', '-'])).toMatch(
      /no argument that starts with -/,
    );
    expect(refusal('crewmill-task', ['claim'])).toBe(
      'crewmill-task claim takes 1 argument',
    );
    expect(refusal('crewmill-task', ['request-checks', 'pr:4'])).toMatch(
      /needs the worktree head/,
    );
    // Without --body-file they would read the installation's scratch root.
    expect(refusal('crewmill-task', ['pr-open', 'b', '--title', 't'])).toMatch(
      /pr-open needs --body-file/,
    );
    expect(refusal('crewmill-task', ['pr-edit', 'pr:4'])).toMatch(
      /pr-edit needs --body-file/,
    );
    // crewmill and crewmill-task read - as a file named -, not standard input.
    expect(
      refusal('crewmill-task', ['pr-edit', 'pr:4', '--body-file', '-']),
    ).toMatch(/not standard input/);
    expect(
      refusal(
        'crewmill',
        ['verdict', 'o/r#1', '--as', 'g5', 'APPROVE', '--body-file', '-'],
        review,
      ),
    ).toMatch(/not standard input/);
    expect(allowed('gh', ['pr', 'comment', '3', '--body-file', '-'])).toEqual([
      'pr',
      'comment',
      '3',
      '--body-file',
      '-',
    ]);
  });

  test('names the file arguments, for the client to send', () => {
    expect(
      fileArguments('crewmill-task', [
        'pr-open',
        'b',
        '--title',
        't',
        '--body-file',
        'body.md',
      ]),
    ).toEqual([
      { index: 5, option: 'body-file', inline: false, path: 'body.md' },
    ]);
    expect(
      fileArguments('gh', ['pr', 'comment', '3', '--body-file=-']),
    ).toEqual([{ index: 3, option: 'body-file', inline: true, path: '-' }]);
    expect(
      fileArguments('gh', ['api', 'graphql', '--input', 'q.json']),
    ).toEqual([{ index: 3, option: 'input', inline: false, path: 'q.json' }]);
    expect(fileArguments('gh', ['auth', 'token'])).toBe(CREDENTIAL);
  });
});
