# Wave 5 - Remember review lessons and find past decisions

## What we already have

A reviewer records a finding in a verdict and a builder can turn a lasting lesson into a reviewed change to [area notes](../notes/README.md).
Private handovers tell the next session where to resume.
Neither gives every provider a short reminder at the point where a mistake might recur.
The desk records questions and answers, the dashboard surfaces outstanding decisions and the builder gets the linked answer.
Finding an older ruling about a different task still takes digging.
Check and queue notices already reach seats and the owner inbox already gathers requests for attention.

For one owner with a few projects, start with decision search and reviewed lessons in parallel.
Try an outbound notice only if the owner misses requests.
Leave shared approvals, imports and GitLab until a second owner or a real source repository needs them.
Skip automatic learning from comments, a vector database, two-way tracker sync and a hosted integration hub altogether.

The lead files only the agreed tasks after wave 4 lands and the owner approves this design.
Search and note editing need no new isolation work.
Delivery must respect [wave 4's session restrictions](https://github.com/aminry/crewmill/pull/809) and its recovery rules for persistent sessions.
External connectors require a place to keep credentials inaccessible even to local tools running with the owner's login.
Wave 4 alone does not provide that boundary.

## First - find an answer without asking again

Add a read-only local decision search over the same project records the desk uses.
Resolve exactly one active repository from the owner's project selection and reject ambiguous scope or any set SESSION_ID_VARIABLES entry or FACTORY_AGENT_ROLE.
This environment check prevents accidental use only.
Run in a private owner context isolated from session processes and deny access where that cannot be enforced.
Keep search off the relay allow-list.
A future project-bound relay read must strip project overrides, derive scope from the session on every request including resume and omit excerpts.

Filter before matching, counting or paging.
Exclude retired pre-cutover archives (state.archives and foreignDecision), installation-wide records and other repositories.
Only current resolved owner decisions verified by the fold with a repository-bound v2 passkey proof and uncompromised key qualify as rulings.
Exclude legacy v1, lead, lead-relay and ownerShell answers.
Show withdrawn and reopened decisions only as inactive history.
Defer supersession until an owner passkey event can bind both same-repository IDs and revisions and the fold can validate and display the replacement.
Never infer precedence from dates.

Match literal words in scoped questions and answers and show the newest ten with ID, revision, date, authority, state, same-project reference and terminal-escaped excerpts.
Bind each authenticated cursor to project, repository generation, query and last sort key and reject stale or altered cursors.
Do not mount the decision archive or send search hits into prompts.
A missing archive makes search unavailable and leaves dispatch and landing alone.

## First - prevent a repeated finding

For example, after a reviewer catches a check against the wrong revision, the lead could write “Match the check to the current head before declaring success.”
Keep the explanation in the area's note and select that sentence for reminders.
Use a small optional table in the existing area index with a stable lesson ID, area, applicable roles, priority, review-by date and one plain sentence.
Keep the source verdict link in the private handover for the lead to verify.
Ask the lead to draft changes and the owner to read the rendered sentences and approve publication.
Treat all authors as untrusted since sessions share the GitHub login.
First add docs/notes/README.md and every participating project's normalized task.areas path to that repository's review.scriptReadMarkdown with the G6 floor and no approval carry.
Require that protection before enabling delivery.
Keep the source verdict link in the private handover.
A builder flags an error to the lead who deletes the row or corrects it under the same ID and seeks fresh approval.

After landing, show the owner the full table from the trusted base and use the existing passkey verifier with a separate lesson challenge.
Sign the purpose, installation, project, canonical repository, normalized path, exact blob SHA-256, installation-issued UTC approved_at and increasing approval generation.
Keep the assertion, signed fields and generation counter under an isolated installation account outside all session access.
Verify the challenge, trusted time at issuance, current generation and active owner key against the installation's trusted owner-keys.json on every use.
Reject future approvals and rollback to older grants.
The owner can revoke or disable immediately through the same passkey path.
Expire each row at the earlier of review_by and signed approved_at plus 90 days.
Require a fresh signature to renew.
Start with generic factory practices in the public index.
A private lesson belongs only in its own approved private project notes.
If the project has no private notes, keep the detail in its handover.
Never derive public entries from a private project or publish private references, even in the approval request.
Treat patches, comments and verdicts as untrusted evidence.
Require a human rewrite and approval, reject markup, links, controls and multiline values, and never interpolate review text or commands.
A sentence filter alone cannot establish trust.

Use only the registered repository's own index per turn, so a private project never inherits another index.
Read a regular Git blob directly from the trusted base tree, rejecting symlinks, path escapes, worktree files and proposed heads.
Verify the grant against those bytes before parsing.
Select matching roles in priority then ID order, dropping whole rows past five entries or 1,024 UTF-8 bytes including the heading.
Label them advisory below current rules and decisions.
Missing, malformed, expired or unverifiable notes yield empty guidance.

Persist a SHA-256 digest per provider history over a canonical length-prefixed encoding of enabled state, verified grant digest and exact rendered bytes including framing and ordered rows.
Compare before every start, send, resume, recycle and retry, treating unknown previous state as stale.
Fence dispatch on change, drain ordinary active turns and cancel immediately on disable or removal.
Recheck at expiry and on publication and revocation, including for idle sessions.
Fence late replies and stop further sends until cancellation or completion is confirmed.
Recover work and a checked project-only handover free of old guidance through wave 4 before retiring any workspace.
Hold for recovery on uncertainty.

For standalone, attach the block to TurnInput and persist its digest alongside the provider session ID before dispatch.
On mismatch discard the old continuation ID and rebuild from the handover in a fresh history, including before crash redelivery of an interrupted turn.
For Paseo, wrap start, send and resume at the installation with the same check and message framing.
Archive and replace the old session from the handover on mismatch and rebind routing before accepting messages.
Require all turn sources to pass that check before enabling reminders.
An empty block allows work after stale context has been retired.
Send only the bounded text over the existing runner channel into a private container.
Keep subscription sign-in and placement restrictions, including the public-only limit where applicable.
Test every adapter with the same approved revision and a hostile patch, then prove start and resume on allowed placements using subscriptions only.

## Later - one-way chat or email

If reminders go unseen, let the owner choose one private chat destination or mailbox per project and event kind.
Start with overdue owner decisions.
An optional sender reads a restricted export of existing notice receipts keyed by project, event ID, kind and destination ID.
Treat that export as hostile even on the installation.
Validate a closed, size-bounded schema and map only allow-listed project, kind and destination ID tuples to sender-owned pinned endpoints.
Send only “Decision waiting” and a sender-configured authenticated inbox root.
Take no URLs, addresses, slugs or outbound text from receipts.
Keep endpoints and credentials in a separate owner-controlled account outside session access.
Verify TLS, reject redirects, cap queue size and rate per destination, log only sender-generated IDs and result codes and accept no replies.
Run independently of the queue, deduplicate successes and retry transient failures for at most a day.
A timeout after delivery may duplicate a reminder.
Disable by dropping the subscription and discarding pending receipts.
Use the inbox directly until a missed request justifies this work.

## Later - a second owner

Today one owner keeps the same passkey, shell and approval steps.
Keep membership, roles, scopes and policy versions in private installation storage verified by the installation.
Keep project details out of the public owner key registry.
Authenticate each reader before serving any dashboard view, API or event stream and filter every response server-side by active person and project.
Readers see scoped status, approvers vote and administrators propose membership changes.
Require the initial owner to verify two distinct people and their keys before enabling a two-person rule.
Once active, require the current quorum for enrollment, removal, role or scope changes, administrator changes, key additions and policy changes including disable.
Allow immediate defensive revocation even if it leaves decisions blocked.

Bind each passkey vote to the person, project, question revision, chosen answer, expiry and policy version.
Count distinct active people once, recheck membership at execution and resolve exactly once on agreement.
Conflicts require a revised request and edits or revocations invalidate pending votes.
For shared requests enforce quorum at both command and event fold, rejecting shell, lead, lead-relay and single-key resolutions.
Keep approval-class requests outside dashboard voting under G6 condition 6.
On compromise reopen affected resolved decisions through reopened_owner_decisions and hold dependent work for fresh votes.
Defer rollout until all paths enforce these rules.
Leave review gates independent.

## Only on demand - bring work in

For an outside tracker, try a manual owner preview of one exported issue first.
Map source instance, project and immutable issue ID to one local issue with a source revision and import receipt.
Allow only an owner-selected private destination, show a redacted plain-text title and body for editing and require explicit approval before filing.
Treat source fields as hostile, omit attachments, mentions, commands and routing labels and keep imports out of automatic dispatch pending normal triage.
Strip closing phrases such as Fixes, Closes or Resolves with issue references and remove HTML including factory markers before preview.
Serialize by source ID and use an opaque keyed digest of source identity and private destination as the reconciliation marker.
Keep the key outside session access and reconcile uncertain writes only against owner-authored issue bodies in that destination.
Verify against a private owner receipt since a shared login can copy a marker.
Hold uncertain creates without automatic retries.
Hold ambiguous matches for the owner.
Keep source links and the source-to-issue map private and never write back.

For GitLab, start with that same import if the need is just tickets.
Defer native hosting until a repository needs to land there.
First commission a separate parity trial mapping instance and numeric project ID, merge request ID, head and target revisions, pipeline result and review evidence to the existing landing checks.
Use an isolated owner-operated connector with repository-scoped access and verify events against the host before trusting them.
Require protected branches and an isolated review-gates publisher whose approvals builders cannot forge or bypass as in wave 4.
Prove stale heads, missing evidence and outages prevent admission only for that repository in scratch before proposing a landing driver.
Keep GitHub landings independent.
Use no provider API keys or new always-on service.

## Tasks for the first release

Search, selection and approval policy can start together using the grant fields above as their interface.
Split prompt delivery from curation so the runtime work has a reviewed input to test.
The later options need a concrete user and a separate scope decision before filing.

```crewmill-tasks
version: 1
wave: factory
epic: FAC
tasks:
  - key: decision-search
    title: Search existing decisions within one project from the owner shell
    role: backend
    size: M
    acceptance:
      - Find a real past ruling by question and answer with bounded paging, authority, state and reference.
      - Exclude retired archives, legacy, shell, relayed, withdrawn and compromised results from authority and reject session callers and cross-project cursors.
      - Missing records leave the desk and landing path available.
  - key: lesson-policy
    title: Protect lesson indexes and verify owner passkey grants on base blobs
    role: backend
    size: L
    acceptance:
      - Require G6 without carry for each enabled index and reject shared-login approval alone, symlinks, worktree edits and wrong project or blob.
      - Exercise a signed grant, replay rejection, revocation and expiry at the earlier of review date and 90 days after approval.
  - key: reviewed-lessons
    title: Select short owner-approved lessons from area notes
    role: platform
    size: M
    acceptance:
      - Walk one public review finding through lead rewrite, selection, correction and deletion using a verified grant as input.
      - Reject unapproved changes, hostile markup and private sources and prove deterministic role selection within five rows and 1024 bytes including framing.
  - key: session-lessons
    title: Deliver current lessons to local and container sessions across providers
    role: backend
    size: L
    depends: [reviewed-lessons, lesson-policy]
    acceptance:
      - Compare the same bounded guidance on every adapter at start, resume and recycle and rehearse a permitted subscription turn in a private container.
      - Replace the text under one ID and prove digest changes reset standalone crash replay and replace Paseo histories from recovered handovers.
      - Disable during a turn and verify cancellation and recovery before reuse, with hostile patches and sibling indexes excluded.
      - Missing notes allow work to proceed and delivery requires no extra guest mount or credential.
```

## For the owner

Start with search and reminders so you can find old answers and builders see the lessons you approve.
I recommend five short tips at most, reviewed every three months.
Keep one owner and the current inbox unless you need a second signature or miss a decision.
If you do miss one, try a private chat reminder first.
Keep filing work directly until another tracker becomes a daily need, then try a manual import before funding GitLab support.
