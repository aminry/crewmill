# Factory seat state

## Read and operate the roster

Run `crewmill roster` to display current seat names, session IDs and models along with any explicit stop decisions.
The factory refreshes its table from the Paseo listing and factory fold.
The lead explicitly reviews and assigns new lead and reviewer sessions with `crewmill seat assign <lead|g5|g6> <session>`.
This preserves the reviewer routing guard when more than one session exists or a retired session is still visible.

Use `crewmill seat stop <standing-role> --reason "<reason>"` and `crewmill seat start <standing-role> --reason "<reason>"` from the owner shell or the current lead session.
A stop excludes the role from automated starts and replacements until a later start decision.
The factory records each decision with its UTC time and reason.
With `review-sessions.on` present, the next `crewmill roster --write` omits explicitly stopped G5 and G6 seats, so retired reviewer rows cannot block builder routing updates.
A refused roster write that remains unresolved after one watch interval triggers `roster-refused` for the lead.
A successful roster write clears the refusal.
Builder rows name task slots and show the current routing ID only while a session occupies the slot.
The task runner uses the concurrent builder cap in `TASK_PROJECT` and disregards old builder stop decisions.

## Start or resume the desk

For a fresh lead session, read the project's rules file and area-note index (`task.rules` and `task.areas` in its project file) in its checkout, then the [factory area notes](README.md).
Run `crewmill roster` and read `handover/lead.md` under factory home through `## History`.
Use the corresponding private file for the other standing seats.
Builder task sessions still read and write `.superpowers/program/handover/<slot>.md` in the product program folder.
Standing seats update their handovers frequently and the files can include local session and incident details.

## Initialize or migrate factory-home state

For a new project with no legacy program, run `crewmill seat init` (or `crewmill --project <id> seat init` in a shared installation) from the owner shell or the project's current lead session before enabling recycling.
The command creates an empty `seat-state.json` and owner-only `handover/` directory and never overwrites existing seat state.

The owner or lead should seed `roster.md`, `seat-state.json` and `handover/` using the reviewed implementation of `crewmill seat import <legacy-program>` before the first tick on the new app.
The import copies the recognized roster, explicit standing stops, and existing standing handover files without editing their sources.
Check current lead and review assignments and verify the paused roles against the old roster record before making the new app active.
Use `crewmill seat start` if a role has been explicitly restarted since that record.
After the new app is active, reconcile any handover edits made during the transition, then run `crewmill seat pointers <legacy-program>`.
The command preserves source data if it detects an unmatched edit.
Ask active seats to use their private paths when writing the next handover.

The product notifier keeps its existing role keys through the generated roster's table format.
When installing the standalone notifier, use the factory checkout's `scripts/program/notify/install.sh` so its plist names the factory-home paths.

## Restore from backup

Restore the roster, seat state and standing handover directory together from a dated `backup/factory/<UTC date>/` snapshot.
Pause automatic factory jobs during restoration, save a copy of the current state, and use `cp -a` from the same dated snapshot to preserve private file modes.
Check `crewmill roster` after the restore and verify the stop decisions before resuming the jobs.
The snapshot uses independent regular-file copies so a live edit cannot alter a backup.
