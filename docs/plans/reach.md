# Wave 5 - Find past answers and remember review lessons

## What one owner needs first

Every provider already gets AGENTS.md and can read the area notes in docs/notes/.
Handovers carry unfinished work, verdicts record review findings and the desk records decisions.
The inbox and seat notices already flag work needing attention.

Start by improving those notes and adding decision search for the lead and owner.
Put lasting rules in AGENTS.md and explain recurring mistakes in the relevant note.
If builders still miss reminders specific to their role or keep following outdated advice, add automatic selection and expiry.
Otherwise stop at search.

The lead files agreed tasks only after wave 4 lands and the owner approves this design.
Search uses existing installation records.
Container delivery follows [wave 4](https://github.com/aminry/crewmill/pull/809) placement and trusted input rules.
Keep subscription access for every provider without provider API keys.

## Find a ruling

Add a read-only installation command for the owner and lead to search one project's desk records by words in the question or answer.
Resolve one active repository and exclude other projects and retired archives before matching.
Show the newest ten with date, reference, who answered, how they answered and whether the ruling still stands according to the desk.
Show withdrawn or reopened answers as inactive and leave uncertain status unknown.
Reuse the desk's authority checks.

Allow the owner shell and registered local lead, rejecting ambiguous scope and other session roles before reading records.
This prevents accidents only since local sessions sharing the owner's OS login can already read the files.
Keep the archive out of containers and search off the relay.
Show escaped results only in the local terminal and keep them out of public posts, logs and other projects.

## Remind a role only if needed

A lead who sees repeated review findings can write a short original sentence in the project's own area index.
Never copy pull request text, comments or verdicts into instructions.
Keep private lessons in that project's private repository alone.
A builder reports an error to the lead, who corrects or deletes the line by pull request.

Protect docs/notes/README.md or the project's configured task.areas path under review.scriptReadMarkdown before enabling reminders.
Require G6 on every change without carrying approval.
Landing on protected main approves the text just as for AGENTS.md.
Read only the registered project's regular Git blob from that trusted base, ignoring worktree edits, symlinks and proposed heads.

Each row has a role, review-by date and one plain sentence.
Skip expired rows after their UTC review date and reject markup, links and control characters.
In file order send at most five whole lines and 1,024 UTF-8 bytes per role including the advisory heading.
Missing or invalid notes leave the session free to start.
Include the block in the initial prompt or fresh handover across Paseo and standalone providers, using the existing runner channel for a private container.
Running sessions keep their earlier tips until a fresh start or handover.
That delay is acceptable because tips cannot override current rules or decisions.
Send urgent corrections directly to affected seats.

## Later, if demand appears

**Chat or email.**
If the owner misses inbox requests, offer a fixed reminder with a private inbox link per subscribed destination.
Keep tokens outside sessions and logs and let sender outages leave landings alone.

**Several owners.**
Keep one owner with today's steps by default.
When a second person needs a vote, design private project roles and require two distinct authorized people to agree on the same decision before releasing it.

**Issue import.**
If repeated copying costs time, preview one external ticket as untrusted text and let the owner approve a private issue.
Remember the source ID privately to avoid duplicates and skip two-way sync.

**GitLab.**
Start with import for tickets.
When a repository needs to land there, prove protected branches and independent review gates in scratch before adding native hosting.

## Tasks

Search and optional delivery can proceed independently.

```crewmill-tasks
version: 1
wave: factory
epic: FAC
tasks:
  - key: decision-search
    title: Find past desk rulings for the owner and lead
    role: backend
    size: M
    acceptance:
      - Find a past answer from both the owner shell and local lead with attribution and current desk state.
      - Exclude retired and sibling records, reject ambiguous projects and builder calls and keep search off the relay.
  - key: session-lessons
    title: Select reviewed role reminders at session start and fresh handover
    role: platform
    size: L
    acceptance:
      - Require G6 without carry on each enabled index and prove a proposed patch and sibling project cannot supply tips.
      - Follow a rewritten finding through protected landing, expiry, correction and deletion within five lines and 1024 bytes per role.
      - Compare fresh prompts across providers including a permitted subscription container and show that running sessions receive corrections only at a fresh handover or restart.
```

## For the owner

I recommend giving the lead search first so you answer fewer repeat questions.
Try clearer notes before adding automatic reminders.
Keep one owner, the inbox and direct filing until you miss requests, need a second signature or regularly copy work from elsewhere.
