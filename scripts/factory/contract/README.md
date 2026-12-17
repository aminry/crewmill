# Contract tests

A project's contract suite runs its own hooks against the released factory.
The project owns the suite and stages its TypeScript sources into this directory in a disposable factory checkout.
Prepare the product checkout at `product/` with its dependencies installed and its `origin/HEAD` set to the project revision under test.
Run `pnpm test:contract` and `pnpm typecheck:contract` from the factory checkout with the staged files.

The factory's own `pnpm test` suite uses the neutral example project in `scripts/factory/example-project/` and covers how the factory runs, validates and routes hooks.
