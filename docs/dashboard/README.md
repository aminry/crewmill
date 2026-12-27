# Dashboard design

Run `node docs/dashboard/serve.mjs` after the frozen workspace install and open http://127.0.0.1:4350.
Run `node docs/dashboard/check.mjs` with Playwright Chromium installed to reproduce all screenshots and exercise confirmation.
Reload to reset the fictional data.
Messages, release, output and passkey confirmation are local simulations.

Inbox collects decisions and links to issue timelines.
Control room groups tasks by delivery stage while Agents lists the fifteen active sessions.
Plan follows export dependencies into the same timeline.
Analytics compares the last week and first-pass outcomes.
Use Cmd-K to find tasks, arrows to move between buttons, Enter to activate and Escape to dismiss.

The system uses a 4 px spacing unit, 12 px metadata, 14 px controls, 22 px card headings and 34 px page titles.
Paper and ink sit above a cool grey canvas with violet actions and mint activity indicators.
The navigation moves to the bottom on small screens.

Preact provides keyed reconciliation for streaming cards and familiar JSX with a small runtime.
esbuild bundles only imported Lucide icons and application code in memory on startup.
The prototype lives outside package files.
The shipped dashboard (`scripts/factory/dashboard/`) builds the same way, in memory at startup with esbuild's WebAssembly build, so packed and source installs serve the same bundle with no built files, and `check-runtime` builds it before an installation publishes a release.
Serve scripts from self under CSP and move dynamic inline styles to classes before enforcing self-only styles.
