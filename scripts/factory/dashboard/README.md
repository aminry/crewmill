# Factory dashboard

The owner's view of the factory: what needs them, what is landing and when, what is in production, the plan, and what happened.
It reads the event log and folded state that `crewmill collect` writes (`.superpowers/program/factory/step1-design.md`), and it never folds the log itself.
The design, the owner's decisions and G6's access model are in `.superpowers/program/factory/dashboard/`.

Phase 1 is read-only on `127.0.0.1:8796`.
The tailnet HTTPS origin (`127.0.0.1:8791` behind `tailscale serve`) accepts owner passkey answers for routine asks and individually confirmed production changes.
The signature covers the production class as well as the repository, ask instance, question, options and answer.
All other approval classes require the desk session, including unknown classes.
Registered passkey public keys live in `scripts/factory/owner-keys.json` and are always read from factory `origin/main`'s committed blob after a fresh fetch (never from a working tree). A repository ruleset on factory `main` (pull request required, no force push or deletion, no bypass actor) is required before the first key is added, and key-chaining (each subsequent key signed by an already registered key) is required before lifting G6 condition 6 at C2. Run `crewmill doctor` to list the registered key fingerprints and check `events.jsonl` for unverified owner resolves.

## The views

The page is one app with four views and a setup page, the same on a phone and a desktop, in light and dark (the system's, or the one the theme button picks):

- **Inbox** (`#inbox`): a briefing of what needs the owner and what lands next, the truth check's note, every item in `crewmill inbox` with the recommended option first and the way to answer it, the asks answered in the last day, and the operating settings.
- **Control room** (`#control`): the pull requests on the line by stage, the trains and what lands next, what landed in the last day, production with its smoke run, and the heavy slots.
- **Plan** (`#plan`): each wave's progress, the waves as a Gantt chart whose axis has dates and whose bars give their exact numbers on hover or focus, and each epic split into plan and follow-ups.
- **Activity** (`#activity`): the event log, newest first, and the incidents of the last day.
- **Setup** (`/setup`, below).

The earlier addresses `#brief`, `#landing` and `#log` open the Inbox, the Control room and Activity.
A desktop has the views in its top bar; a phone has them in a bar fixed at the bottom, which never covers the end of a view.

Over any view, panels open and close without leaving it:

- A pull request's **timeline** (`#pr-<n>`, from a card, a train's member or an Activity line): its issues and links, each change of state, every review round with its findings and the G5 text, each CI result with its failed jobs and run, the queue's blockers, the trains that carried it and how they ended, its landing, the notes sessions left on it, and the live output of its role's session where the chat can read it.
  It is read from the event log when it opens (`/api/task?subject=pr:<n>`).
- The **chat** (`#chat`, below).
- **Passkeys**, on the tailnet page with owner answers (below).
- The **command palette** (Cmd-K or Ctrl-K): the views, the panels, the theme, each open ask and each pull request on the line.

The bar also shows how fresh the data is and whether the page is live, and the **Alerts** button when the dashboard has phone alerts.

## Run it

```sh
node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/factory/dashboard/server.ts
```

It reads `~/.local/share/crewmill/state.json` and `events.jsonl` (or the directory in `FACTORY_DATA`).
With neither file yet, the page says there is no data and fills in by itself when the collector writes them.

While the first snapshot loads, the page shows a loading message and receives the completed views over the event stream.
Each project reads its own files in a worker and groups changes over 100 ms.
Doctor and watch give the local listener two seconds to answer `GET /healthz` with HTTP 204, including while those readers are busy.

Open Control room at `#control` for Delivery or `#tasks` for Tasks.
Tasks starts in the selected project with open issues and completions in the last 24 hours.
Select All projects to include other enabled projects, or choose a completion date to see older work.
A card opens the issue history even before a pull request exists.
Back and Escape return to the same card if it has moved.
Output follows the recorded session until reassignment.
Lead chat starts an editable message with the issue link in the owning project.

The dashboard publishes a dated issue list in `tasks` on the views response and stream.
With several projects, `taskProjects` contains the available snapshots and the project switcher lists all enabled projects, including those still loading or unavailable.
Each snapshot’s `version` in that array is local to its worker.
Use the project ID and subject together as a key.
Check `generatedAt` and `stale` before using an old list after a reader failure.
The list includes historical completions so a date filter can widen the default day without another read.
Spend uses the task report's 90-day window and includes known costs only.
A missing spend has no known result, and a shared pull request can appear on several issues.

Read one history with `GET /api/issue?project=<id>&subject=issue:<n>`, using the card's project.
The response combines issue events and linked pull request timelines in time order.
A gap indicates missing log evidence.
Use the pull request link's project and subject with `/api/task` for the full pull request view.

Live views publish pre-aggregated daily check counts in `checkBuckets` rather than raw per-check arrays, and omit top-level `analytics` when `analyticsProjects` is present.
Read bounded check-run evidence on demand with `GET /api/analytics/checks?from=<iso>&until=<iso>&project=<id>&model=<name>&limit=<n>` (omitting `project` queries all configured projects; `limit` defaults to 200 and caps at 500).

It listens on two ports, both on `127.0.0.1` only:

- **8796**, for this Mac: open `http://127.0.0.1:8796/`. (the first choice, is another dashboard's on the owner's Mac.)
- **8791**, for `tailscale serve` only. It answers only requests whose `Tailscale-User-Login` is the owner's and whose `Host` is the Mac's tailnet name, and refuses everything until `owner_login` is set.

Settings live outside git in `~/.config/crewmill/dashboard.json` (every key is optional):

```json
{
  "owner_login": "the owner's tailnet login",
  "tailnet_host": "the Mac's tailnet name, for example mac.example.ts.net",
  "port": 8796,
  "tailnet_port": 8791,
  "time_zone": "America/Los_Angeles"
}
```

To reach it from the owner's phone, publish the tailnet port on the tailnet with HTTPS (never `tailscale funnel`). The tailnet's other users' devices can reach the port; the dashboard's own owner-login check (above) is what keeps them out, and the owner declined a tailnet ACL on it (2026-12-01):

```sh
tailscale serve --bg --https=8445 http://127.0.0.1:8791
```

## Agents

Open `#agents` to see the sessions the last successful runtime collection listed for every enabled project.
Filter by project, role, provider and state together.
Each row shows the session ID prefix, current claim or review, model, quota account, age since creation and cumulative reported cost in USD.
Closed sessions stay visible until archived.
A missing cost means the runtime did not report one.
The collector uses the same listing as status, so opening the page makes no runtime calls.

## Several projects

In an installation with a project registry (`projects.json`, see [Several projects in one installation](../../../docs/guides/installations.md#several-projects-in-one-installation)) the dashboard reads each enabled project from its own home and serves them from the one process.
The page is the first project's, in the registry's order, and a project picker in the bar switches between them.
Each project in it says how many items wait for the owner there.
The address of a project's page is `/?project=<id>`; its live updates use the same query, and an id that is not an enabled project is a 404.
With one project, or with no registry, nothing changes: no picker and no query.
A registry with no enabled project is an error at startup, not a reason to serve the data folder.

Phone alerts cover all projects through the same devices.
Tap an alert to open the item's card in its project.
A reminder follows once four hours after the initial alert if the item is still open.
Its waiting time and the digest order use the age of the request, including time held overnight.
When upgrading, the first snapshot starts the reminder clock for existing items and preserves previous reminder attempts.
At 09:00 in the dashboard's time zone, a daily digest lists open titles oldest first, with a count of any that do not fit.
It opens the project with the oldest item and skips empty inboxes.
The first start treats existing items as known and skips a digest whose time has already passed.

To change that schedule, add this field alongside `version` in the installation's `installation-settings.json` and restart the dashboard.

```json
{
  "version": 1,
  "inboxAlerts": {
    "reminderMinutes": 240,
    "digestTime": "09:00",
    "quietHours": { "start": "22:00", "end": "07:00" }
  }
}
```

Each setting is optional.
An invalid schedule logs a warning and the dashboard uses the defaults until you correct the file and restart.
Run `crewmill doctor` for the settings error.
Use 24-hour local times and a reminder age in whole minutes from 1 to 525600.
Quiet hours start at the first time and end just before the second, wrapping across midnight if needed.
Omit them or set equal times for alerts around the clock.
The dashboard sends held alerts for items still open when quiet hours end.
Incidents and desk usage limits go through immediately.
With several projects, an ask or desk usage-limit alert names its project (`[shop] ...`) and opens that project's dashboard.

![Phone review](../../../docs/dashboard/Inbox-review-390.png)
[Desktop review](../../../docs/dashboard/Inbox-review-1280.png)

The Inbox shows open questions across enabled projects, with the project beside each question.
On the tailnet page, choose an answer to put it in the review list.
Notes and free text stay with the answer.
Review up to 12 questions and their answers, then choose **Confirm all** to sign the displayed list once.
Confirming one draft takes the same single click.
Drafts stay in memory while you change tabs inside the app.
The browser warns before leaving or reloading with unsigned answers.
Leaving never sends an answer.
Each recorded answer keeps the complete signed list, including the project, repository, opening, question, options, answer and note.
The dashboard checks each question again under its project's log lock.
If one has changed or closed during confirmation, the review shows its reason alongside the results of the other answers.
Review the remaining drafts before signing a fresh list.
Design approvals and passkey changes keep their own confirmations.
For setup, open the current plan from the card and verify the step before applying it with your passkey.
Provider sign-ins show the terminal command and holds show what to send the lead.
The dashboard folds each answer and sends its notice in a process that loads the settings of the project that owns the question.
The decision appears in that project's event log and snapshot.
The Passkeys panel manages the installation's shared keys.

## Chat

The chat panel (**Lead chat** in the bar) shows the selected project's current roster session, with the lead selected initially.
On standalone it shows the messages each turn took, replies, tool names, the last outcome and the inbox.
On Paseo it checks the session's team and role and reads the recent text timeline.
Some CLI versions omit prompts and turn boundaries, so the page marks this limit and shows the latest outcome from session status.
It remembers up to 50 dashboard sends per session until they leave the history window or the process restarts.
A waiting message has been accepted by the runtime and awaits confirmation in history.
If Paseo or its text history is unavailable the page explains why delivery is disabled.
Use `/api/chat?role=platform&session=<current-id>` to read a task's output.
The read stops returning output as soon as that role's roster ID changes.
On wide screens the conversation docks beside the active view.
On smaller screens Escape or Close returns to the invoking control.
Issue, PR and Actions run references open in a separate tab using the selected repository.
Bare numbers and markup stay plain text.
The composer pins the role and session while drafting and asks for review if the roster changes.
The panel reads the session again every 3 seconds while it is open, and keeps the latest 300 entries of it.
Only the record's last turn says how it ended, so a turn that ended before the page first looked shows no outcome line.

Both listeners show the conversation; only the tailnet page sends.
A message is confirmed with an owner passkey over a challenge the server builds from the project's repository, the role, the session the roster names, the exact text and the configured origin, valid for 2 minutes and used once, and verified against the owner keys freshly read from factory `origin/main`, as answers are.
It then goes through `crewmill send`'s own path (`sendToRole`), so it reaches the session by the same delivery rules as a line typed in `crewmill chat`.
A roster that names another session by the time the passkey answers gets nothing, and the owner sends again.
The standalone session's log records each message with the device whose passkey confirmed it.

Each project's reads and sends run in a process of its own with that project's settings loaded (`chat-process.ts`), as its answers do.

## Goal reads and lead requests

`GET /api/goals` lists the selected project's open goals.
Use `?goal=41` for the trusted design candidates and `&pull=7` to select one when there are several.
The project worker reads one design on demand with the same head, author, branch, goal and task checks as the goal command.
The response includes the check time, design, approval records, head-specific Inbox slug and state, and the issue for each filed task key.
A recorded issue whose current state could not be joined has a null state.
Use the existing Inbox answer flow for approval.

On the tailnet listener send `role: "lead"`, `text` and a `goal` object to both chat POST routes, with the nonce and assertion on the second request.
Use the current roster lead on either runtime and include the session ID from chat to pin the recipient before preview.
The challenge covers the action, exact text, project repository and lead session.
Display the returned `preview` for confirmation before calling the passkey.
The two design actions also require the goal number as a decimal string, the pull number as an integer and the full lowercase head SHA in that object.
Every read and write takes the same project query parameter as chat.

| goal.kind          | text                                                                                                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`           | The outcome. A retry looks up the open issue by the CLI marker and can notify the lead again.                                                                                                  |
| `revise`           | The proposed JSON task array in plan order, omitting source line numbers. The server preserves the plan labels, validates the whole block and sends the lead both blocks with the signed head. |
| `request-approval` | `Request approval` asks the lead to open a missing approval ask for that head.                                                                                                                 |

On a conflict, reload the design and review the new head before signing again.
After an uncertain response check the goals list and lead conversation before retrying.
Keep outcomes and revisions in the request body and in memory only.

## The setup page

`/setup` (with `?project=<id>` in an installation with several projects) shows the project's setup plan: what `crewmill setup <owner/repo> --plan --json` finds, what it still asks and the exact changes it would make.
It is the last of the views in the bar, on a phone too, when the project has a setup plan.
Each step shows its detection lines, every question with its suggestion and reason (a secret's only says where it is answered), the preview of each change and why the step needs the owner's yes.
On this Mac's port the page only reads the plan; on the tailnet the owner can apply a step with a passkey (below).

The plan is read with the dashboard's own release, in the project's environment, only when the owner asks: on the page's first open and on **Refresh**, never on a timer.
A refresh is a POST to `/api/setup/refresh` whose `Origin` is the page's own, port included (on the tailnet, the configured origin), and one pressed while a read is going joins that read, so the owner's login reads GitHub once per read.
A read that does not stop within five seconds of its timeout is killed.
A read takes up to a minute and stops after three, and the page says how old the plan it shows is.
A read that fails (the command exits non-zero, prints no plan, or prints one that does not follow `setup/plan.schema.json`) shows why and no steps, never the plan of an earlier read.
Every string of the plan is shown as text: HTML-escaped, with each character a terminal or the browser's bidirectional layout acts on written as a `\u` escape (`printable.ts`), since names and file contents come from the repository.
`install.sh` gives the job the tools the plan checks (those of the collect job, and Homebrew and the provider CLIs where they are installed), so it sees what a terminal does.

### Preview answers for one step

On the authenticated listener, POST `{repository, step, answers}` as JSON to `/api/setup/preview` with the same project selector as Apply.
The repository must match the selected project, which supplies the installation home and checkout.
Send only the current step's answers keyed by question ID, using JSON strings for text and choices, booleans for switches and string arrays for lists.
An omitted answer resumes a saved choice when available, while `[]` explicitly selects no jobs.
For a secret, use the terminal's hidden prompt and refresh.
A rejected answer returns 422 with the question ID in `field` when known.

The reply holds `repository` and a one-step `plan` with the same shape as Refresh.
Request another preview after each edit and discard later step previews.
Use the step's digest for both Apply requests, even when only saving answers.
The project process holds drafts in memory and sends them to setup on standard input.
Under the home lock setup checks the signed digest against the submitted and inherited answers, target and fresh plan before recording the approval.
After verification it saves remembered answers and asks run-only questions again on the next run.

### Apply a step with the owner's passkey

On the tailnet page each step with changes to make has **Apply**, for exactly the plan the page shows (its `digest`); this Mac's page says where to find it.
Apply asks `POST /api/setup/apply/challenge` for a one-use challenge over the project, the step and that digest, valid for two minutes, and has the owner's passkey sign it.
`POST /api/setup/apply` checks the assertion against the owner keys on factory origin/main before anything runs, then runs `crewmill setup <owner/repo> --only <step> --yes --approve <step>=<digest> --owner-passkey -` in the project's environment with the proof on standard input (`src/setup-apply.ts`).
Both routes exist only on the tailnet listener, from the configured origin, like owner answers.
A digest that is not the latest plan's is refused with a prompt to refresh the plan, and so is a run whose step plans something else by the time it runs (setup exits 3).
The setup run checks the passkey again, records the yes with its assertion in `setup-state.json` (`by: owner:<device>`), refuses one already used, and makes that step's changes only.
One apply runs at a time per project; while it runs the page says so, and when it ends the plan is read again.
The page keeps each step's latest outcome (applied, not applied because the plan changed, refused, or failed) with the run's output, opened at its end when it did not apply.

## Keep it running

`install.sh` installs it as a launchd agent, `io.github.crewmill.dashboard`, with the truth check (`io.github.crewmill.truth`, below), after the factory's own `scripts/factory/install.sh`:

```sh
scripts/factory/dashboard/install.sh
```

The agent runs the dashboard from the published factory app release (`~/.local/share/crewmill/app`), starts it at login, restarts it if it stops, and logs to `~/.local/share/crewmill/dashboard.log`.
When the collector publishes a factory app release, the server exits cleanly and launchd starts it again on the new code (`FACTORY_DASHBOARD_RESTART_ON_CHANGE=0` turns this off).
Product landings leave the dashboard running with the project settings and fonts it read at startup.

## Heading font

A project can give the page's headings its own font: commit a WOFF2 file of at most 512 KiB as `.factory/dashboard-font.woff2` on its default branch.
The dashboard reads the committed file at startup, from the installation's primary project.
Without one, or when the file cannot be used (the log says why), headings use the page's own font, Inter Tight.
`install.sh --uninstall` removes the agent.

## Try it with the fixture

```sh
node --experimental-strip-types scripts/factory/dashboard/fixture.ts /tmp/dash-data --live
FACTORY_DATA=/tmp/dash-data node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/factory/dashboard/server.ts
```

`--variant=alpha`, `--variant=trouble`, `--variant=collector` and `--variant=empty` show other states the page can take.

## How it works

- `src/model.ts` turns `state.json` into what each view shows, and `src/views.ts` turns that into the views' data (`ui/data.ts`): every fact and word the page shows, as JSON.
  The server writes no view markup.
- The plan counts each wave and epic as its plan tasks plus its backlog issues (a plan task's own issue counted once), shown as `plan x/y · follow-ups n open` (adding `, m done` when closed follow-ups exist).
  A closed issue counts as done; for a plan wave the backlog keeps only issues it saw open, so one closed before that is not counted.
  A wave that exists only as a `wave:*` label has a lane with no dates, and its epic takes the title of the epic issue.
  For such a wave the backlog collector also reads the wave's closed issues with their labels as they are now, so work done before the collector saw it, or labelled after it closed, counts; an issue closed as not planned leaves the counts.
- `src/store.ts` is the one reader of the files. It loads the snapshot, takes the last events up to its `log_offset`, and reads on from there, so Activity never misses or repeats an event; a new `log_id` (rotation) starts it again.
- `src/http.ts` serves the page, the views as JSON for the 30-second poll (`/api/views`), the same views pushed as server-sent events when anything changes (`/api/stream`), a pull request's timeline (`/api/task`), and the raw state (`/api/state`).
  The page (`src/shell.ts`) is a shell: the app's script and style sheet, and a JSON block with the page's settings and the first views, so the first paint needs no second request.
- `ui/` is the app, in Preact with TypeScript and Lucide icons (`ui/icons.ts`).
  `src/bundle.ts` bundles it in memory with esbuild's WebAssembly build when the server starts (under a second), and the server serves it at `/assets/app.js` and `/assets/app.css` under a digest of both, so a new release is never served from a stale cache.
  A release ships the sources only, and `project-cli.ts check-runtime` builds the bundle on an installation's production dependencies before `update.sh` publishes the release.
- `ui/live.ts` keeps the views current from the stream, falls back to polling while it is down, and keeps relative times current; new items rise in.
- `src/chat.ts` reads a project's roster sessions and sends the owner's confirmed messages, in the project's chat process; `ui/chat.tsx` shows the conversation.
- `src/access.ts` decides who may read; G6 reviews every change under `scripts/factory/` (`G6_PATHS`).

## The truth test

`truth.ts` checks that the page shows what is true: it builds the dashboard's model from the live state and compares it with GitHub (open PRs and their draft flags, the trains that landed on main in the last day, main's head), the production and staging health endpoints (the builds they run) and Actions (the newest gate on the staging build, the newest production smoke run).
A staging run dispatched without `gate=true` counts there when it ran the hosted suite, and the page marks it as no release gate.
It writes `~/.local/share/crewmill/truth-latest.json`, prints each confirmed mismatch, and exits 1 when it found any confirmed mismatch.
When any mismatch appears on the first read (such as a draft or queue badge that just changed), it runs one fresh collect (`github`, `history`, `actions`, `deploys`) under `collect.lock` and re-checks against fresh live truth.
If the lock is busy or the collect is incomplete, it records a deferred check and tries again on the next scheduled pass, preserving the previous successful check's evidence.
A previously confirmed discrepancy stays red while it is still observed, or until a newer snapshot shows it has cleared.
Deferrals lasting an hour fail the job and are shown in red.
Differences after the fresh collect await confirmation on the next truth pass, because a change can happen during the refresh itself.
Only the same finding after successful refreshes of two truth passes on advancing snapshots is reported as a mismatch, even if other passes defer between them.
Changing aggregate counts, source commits or timestamps do not reset confirmation when the same discrepancy is still shown.
Each pull request or train in a grouped finding is confirmed individually, with the expected badge direction retained and the gate tied to its staging build.
The report's read, confirmation and atomic replacement run under its own lock; a late result from an older observation cannot replace the newer report.
What changed within 10 minutes of the snapshot is left alone, because the collector writes every 2 minutes.

```sh
node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/factory/dashboard/truth.ts
```

`install.sh` runs it at install and every 15 minutes, so a collector or dashboard deploy is checked within 15 minutes.
The Inbox shows the latest report under the briefing: confirmed mismatches in the red pen, pending or deferred checks, or "checked ... no differences" with the check's age.
A report older than 2 hours is shown as "has not run since".
CI runs the comparison and the parsing on fixtures (`test/truth.test.ts`).

## Checks

- `pnpm exec vitest run scripts/factory`: the view model, renderer, log reader, access rules, config and server, on temporary directories.
- The browser check renders every view (Inbox, Control room, Plan, Activity and Setup) of every fixture variant at 390, 1024 and 1440 px wide, light and dark, with the chat, a timeline and the command palette open over it.
  It fails on a console error, horizontal overflow, a child spilling out of its box, clipped text, or content the fixed bottom tab bar covers.
  It renders the setup page with a plan, a failed read and a read going, and the tailnet setup page with Apply and its outcomes.
  It then checks live updates, reconnection, the setup page's Refresh, Apply with a stand-in passkey, the theme toggle, the Cmd-K palette, the timeline panel, the Plan chart's tooltips and the project select.
  It writes a screenshot of each screen for a pixel pass:

  ```sh
  node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/factory/dashboard/check.ts <out dir> [variant ...]
  ```

  It loads the project's settings like every command, so outside an installation's commands set `FACTORY_PRODUCT_DIR` to a product checkout.
  The variants are the fixture's, `projects`, `setup`, `apply`, `live` and `controls`.
  Its scratch files go under `FACTORY_SCRATCH`, the scratch root by default.

- The passkey check registers, answers and refuses with a virtual authenticator in Chromium, through the Inbox and the Passkeys panel:

  ```sh
  node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/factory/dashboard/check-passkey.ts
  ```

### Compare the Inbox at two revisions

Run the Dashboard capture workflow on protected main with the number of an open pull request based on that tip.
The workflow resolves both commits once and rejects a moved head during fetch.
Each hosted job builds the same main harness and supplies only the selected revision's `scripts/factory/dashboard/ui` files.
This measures the UI against main's dashboard server, dependencies, public assets and frozen tonight fixture.
A change outside that directory needs its own check.
The page controls what the screenshot shows.

Each job prints a receipt and leaves `result.json` and, when captured, `inbox.png` under `$RUNNER_TEMP/capture` until the runner is discarded.
Exit 0 means a visible Inbox ask, 1 a missing ask and 2 a capture error.
Treat the image as untrusted even if the assertion passed.
The receipt is the durable job log output.
The raw images stay on their respective runners pending a separate sanitizer and publisher.

## Add or remove an owner passkey

Open **Passkeys** on the owner’s tailnet dashboard.
On the new device, enter a name and select **Add a device**.
Check the device name and grouped fingerprint before selecting **Confirm with a registered passkey**.
Choose the existing passkey in the browser’s prompt, including a nearby device if offered.
For removal, select the device by name and fingerprint, then confirm with a different registered passkey.
Keep at least one device registered.

The dashboard links to the factory pull request after confirmation.
The G5 and G6 reviewers verify that it appends exactly one correctly signed record to the registry, and update the branch from main if an unrelated landing has moved the base.
The factory merges it after its ordinary checks and approvals pass.
A conflicting registry edit requires a fresh confirmation.
The device list reflects factory main when you reopen **Passkeys**.

Revocation marks a key inactive and preserves the signed chain for the remaining devices.
The live dashboard requires a fresh read of factory main before using an owner passkey.
Routine removal preserves answers in the signed checkpoint of each project's event log, captured when preparing the change.
A project added after a removal has no history preserved for the removed key.
Older answers and removal checkpoints without a repository apply only to the event log in the installation's root, where the previous dashboard supported passkeys.
The fold refuses answers from the withdrawn key after that checkpoint, even if they carry an earlier timestamp.
Select **Compromised passkey** to invalidate all answers signed by that key.
Run `crewmill doctor` to list the decisions that reopened.
It also reports a checkpoint mismatch if the signed log prefix was edited or removed.

### Recover after losing every passkey

Open **Passkeys**, enter a new device name, then use **Lost all registered passkeys?** to download a new public registry entry.
Ask the lead to verify the device and fingerprint directly with the owner, outside GitHub and the dashboard's normal confirmation flow.
Open a manual factory PR replacing the registry with that single entry, and require G6 to review the recovery and verify the out-of-band confirmation before approving.
This reinstates one trust root under the same reviewed process used to register the initial passkey.
