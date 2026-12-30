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
Resolve the project from the trusted invocation context and restrict session access at the installation before reading records.
Deny ambiguous scope and keep installation-wide rulings owner-only.
For each decision return its ID, revision, date, authority, state and same-project reference.
Match literal words in question and answer within that scope and return the newest ten with a cursor.
Show escaped excerpts only to the owner in a private terminal.
Omit unverified legacy answers from authoritative results and mark withdrawn or superseded answers with the replacement reference when available.
Never infer that the newest matching text overrules another decision.

For a later session search, expose a read operation through the relay for guests with a project-bound session and check access again on resume.
Where a shared login cannot enforce that boundary, keep search owner-only and share reviewed guidance through the project checkout.
Do not mount the decision archive or send search hits into prompts.
A missing archive makes search unavailable and leaves dispatch and landing alone.

## First - prevent a repeated finding

For example, after a reviewer catches a check against the wrong revision, the lead could write “Match the check to the current head before declaring success.”
Keep the explanation in the area's note and select that sentence for reminders.
Use a small optional table in the existing area index with a stable lesson ID, area, applicable roles, priority, review-by date and one plain sentence.
Keep the source verdict link in the private handover for the lead to verify.
Only the project lead proposes or edits entries and the owner approves the exact revision before publication through normal review.
A builder can flag an error to the lead.
Delete a bad row or replace it under the same ID through the same process and let overdue rows expire automatically by setting a maximum lifetime of 90 days from approval.
An owner can disable reminders immediately and retire affected histories before resuming work.

Start with generic factory practices in the public index.
A private lesson belongs only in its own approved private project notes.
If the project has no private notes, keep the detail in its handover.
Never derive public entries from a private project or publish private references, even in the approval request.
Treat patches, comments and verdicts as untrusted evidence.
Require a human rewrite and approval, reject markup, links, controls and multiline values, and never interpolate review text or commands.
A sentence filter alone cannot establish trust.

Have the installation read only the approved base revision from a trusted checkout and verify the owner's approval against the exact content and project.
Ignore guest edits and proposed heads.
For each turn select matching roles in priority then ID order, dropping whole rows past five entries or 1,024 UTF-8 bytes including the heading.
Label them advisory below current rules and decisions.
Skip missing, malformed or unverifiable input and continue the turn.
Use the common turn input before provider formatting for every enabled CLI and Paseo, including fresh, resumed and recycled seats.
Compare the selected IDs on resume and start a fresh provider history with the current handover if they changed, including on removal.
Respect wave 4 recovery before retiring the old workspace.
Send only the bounded text over the existing runner channel into a private container.
Keep subscription sign-in and placement restrictions, including the public-only limit where applicable.
Test every adapter with the same approved revision and a hostile patch, then prove start and resume on allowed placements using subscriptions only.

## Later - one-way chat or email

If reminders go unseen, let the owner choose one private chat destination or mailbox per project and event kind.
Start with overdue owner decisions.
An optional sender reads a restricted export of existing notice receipts keyed by project, event ID, kind and destination ID.
Send a fixed “Decision waiting” and a link to the authenticated inbox without project or issue text.
Keep endpoint addresses and webhook or mail credentials in a separate owner-controlled account outside session access.
Pin destinations, reject redirects, log only receipt IDs and result codes and allow no replies or approval links.
Run independently of the queue, deduplicate successes and retry transient failures for at most a day.
A timeout after delivery may duplicate a reminder.
Disable by dropping the subscription and discarding pending receipts.
Use the inbox directly until a missed request justifies this work.

## Later - a second owner

Today one owner keeps the same passkey, shell and approval steps.
If two people need to share decisions, extend the owner key registry with a person ID, project scope, role and active credentials.
An administrator manages membership, an approver answers scoped requests and a reader sees only scoped status.
Let the administrator opt specific decisions into a two-person rule only after two eligible people enroll.
Bind each passkey vote to the person, project, question revision, chosen answer, expiry and policy version.
Count distinct active people once, recheck membership at execution and use the existing resolution path exactly once on agreement.
A conflicting vote holds for a revised request.
Revocation, changed scope or edits invalidate pending votes.
Require the current quorum to lower the rule and preserve the audit trail.
Keep the single-login shell bypass out of shared decisions and defer rollout until every resolution path can enforce this.
Leave review gates independent.

## Only on demand - bring work in

For an outside tracker, try a manual owner preview of one exported issue first.
Map source instance, project and immutable issue ID to one local issue with a source revision and import receipt.
Allow only an owner-selected private destination, show a redacted plain-text title and body for editing and require explicit approval before filing.
Treat source fields as hostile, omit attachments, mentions, commands and routing labels and keep imports out of automatic dispatch pending normal triage.
Serialize by source ID and reconcile an uncertain create against a stable marker before retrying.
Hold ambiguous matches for the owner.
Keep source links private and never write back.

For GitLab, start with that same import if the need is just tickets.
Defer native hosting until a repository needs to land there.
First commission a separate parity trial mapping instance and numeric project ID, merge request ID, head and target revisions, pipeline result and review evidence to the existing landing checks.
Use an isolated owner-operated connector with repository-scoped access and verify events against the host before trusting them.
Prove stale heads, missing evidence and outages prevent admission only for that repository in scratch before proposing a landing driver.
Keep GitHub landings independent.
Use no provider API keys or new always-on service.

## Tasks for the first release

Search and lesson publication can start together.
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
      - Prove withdrawn and unverified records cannot appear as current rulings and a second project cannot leak through matching or output.
      - Missing records leave the desk and landing path available.
  - key: reviewed-lessons
    title: Select short owner-approved lessons from area notes
    role: platform
    size: M
    acceptance:
      - Walk one public review finding through lead rewrite, owner approval of the exact content, correction, expiry and deletion.
      - Reject unapproved changes, hostile markup and private sources and prove deterministic role selection within five rows and 1024 bytes including framing.
  - key: session-lessons
    title: Deliver current lessons to local and container sessions across providers
    role: backend
    size: L
    depends: [reviewed-lessons]
    acceptance:
      - Compare the same bounded guidance on every adapter at start, resume and recycle and rehearse a permitted subscription turn in a private container.
      - Prove a changed or removed lesson retires stale context safely and a patch or sibling project cannot supply guidance.
      - Missing notes allow work to proceed and delivery requires no extra guest mount or credential.
```

## For the owner

Start with search and reminders so you can find old answers and builders see the lessons you approve.
I recommend five short tips at most, reviewed every three months.
Keep one owner and the current inbox unless you need a second signature or miss a decision.
If you do miss one, try a private chat reminder first.
Keep filing work directly until another tracker becomes a daily need, then try a manual import before funding GitLab support.
