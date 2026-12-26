# Dashboard design

Open [the prototype](index.html) locally at 390 and 1280 CSS pixels.
Choose Beacon, answer its question, then follow Plan to Control room and expand the review timeline.
Switch to All projects to see the other question and both agents.
Reload to reset the fictional snapshot.
The owner reviews these flows and the stack choice before shell work starts.

## Navigation and layout

Start in Inbox across all projects so a quiet project cannot hide another project's decision.
Keep the selected scope across all five destinations and show project and agent on every record.
Use stable project and record IDs in production URLs so Back restores scope and detail.
Group Usage and cost, Setup and Settings under More in the shell.
Keep lead chat available from each view with the selected project explicit before sending.
Preserve existing setup questions, push preferences and task links.

At 320 pixels stack cards and lanes in reading order, wrap actions and scroll only the navigation strip horizontally.
At desktop widths cap content at 1080 pixels and arrange lanes three across.
Use system type at 16px with 1.5 line height, 32-52px headings, a 4px spacing scale and 44px minimum targets.
Use forest green for selection and actions, neutral surfaces and thin borders for grouping, and text for state.
Follow system colour preference using the prototype's light and dark tokens.
Keep visible focus rings, native disclosures and labelled controls.
Offer 1 through 5 in navigation order, with a disable setting and suppression in editable controls.
Tab and Enter reach the same actions.
Move focus to the heading after removal and announce the result politely.

## Live behaviour

Render a complete snapshot first and poll for newer revisions with one outstanding request per scope.
Discard late responses after scope changes.
Patch keyed rows while preserving focus, expanded timelines and scroll position.
Buffer output in a bounded tail and offer Jump to latest when reading older lines.
Announce counts instead of streaming every line to screen readers.
On disconnect retain the last snapshot with its timestamp and Retry, disabling answers until refreshed.
Show All caught up only after a successful empty response.
Bind passkey confirmation to project, item and answer and remove the row only after acknowledgement.
For production, secrets, billing and data show the exact terminal instruction supplied by the server.

## Stack decision

Recommend server-rendered HTML with small plain JavaScript modules and shared CSS.
The static exercise uses one scoped list for five views, native disclosure for timelines and fragment history for navigation without dependencies or compilation.
It also exposes a limit: replacing the list closes disclosures and loses focus, so production needs stable keyed updates.
Test server markup with existing view tests and exercise scope changes, delayed responses and keyboard focus in a browser.
A component framework would simplify reconciliation for independently streaming cards and editable graphs, at the cost of a compiler, bundle verification and release assets for source installs.
Revisit it if a live board trial loses focus or requires custom reconciliation across multiple views.
The prototype exercises local interactions only and leaves streaming performance unmeasured.
