# Writing docs

These rules keep the documentation true to the code and easy to read for an engineer who has not seen the factory before.

## Put each page where its reader looks

The documentation has four kinds of page, and each page is one kind:

| Kind | Answers | Lives in |
| --- | --- | --- |
| Tutorial | "Get me from nothing to a working factory." | [`docs/getting-started.md`](../getting-started.md) |
| Concept | "How does this part work, and why?" | [`docs/concepts/`](../concepts/overview.md) |
| Guide | "How do I do this one job?" | [`docs/guides/`](../guides/project-file.md) |
| Reference | "What exactly does this command or field do?" | [`scripts/factory/README.md`](../../scripts/factory/README.md), the schema and the contract formats |

A concept page explains and links to the reference for every rule; a reference page lists every rule and links back to the concept for the why.
The [README](../../README.md) stays short: what the factory is, one diagram, a quick start and the map of these pages.

## Describe the current code

- Write what the code does now, never how it came to be: no history, no "before", no "used to".
- Name a setting, command or file exactly as the code spells it, in backticks.
- Show a command only when it runs as written from where the page says to run it.
- Name no project, host, account or person; use `acme/shop` and reserved example domains in examples.
- When code points at a section of these pages (a comment such as `README, "Working on the factory"`), keep that heading or update the pointer in the same change.

## Write for scanning

- One full sentence per line, so a diff shows exactly what changed.
- Use plain hyphens, never em dashes.
- Lead each page with one or two sentences that say what it covers and for whom.
- Prefer a table for a set of parallel facts, a numbered list for steps, and a short paragraph for reasoning.
- Link the first mention of another page's subject, and end a concept page with where to go deeper.

## Diagrams

- Draw flows, architecture and state as [Mermaid](https://mermaid.js.org/) code blocks, which GitHub renders, so a diagram changes in the same diff as the behaviour it shows.
- Keep a diagram to one idea and about a dozen nodes, with labels in the page's own words.
- Use an image only where a picture explains more than a diagram can, keep it under about 1 MB in [`docs/assets/`](../assets/), and give it alt text that says what it shows.

## Check a docs change

- Run `pnpm format:check`, `python3 -I scripts/ci/check-project-names.py` and `node scripts/ci/check-private-details.ts HEAD`.
- Check every relative link and `#anchor` you added or moved.
- Preview the page on GitHub, or in an editor with Mermaid support, to see the diagrams render.
