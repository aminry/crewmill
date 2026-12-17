# Contributing

Open an issue to discuss a change or report a reproducible bug.
For suspected vulnerabilities, follow [the security policy](SECURITY.md).

Use the Node version in `.nvmrc` and the pnpm version in `package.json`.
Run these checks from the repository root before opening a pull request.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
```

The tests use the bundled example project.
Include the behavior you changed, how to reproduce it, and the checks you ran in your pull request.
Use synthetic project data in tests and examples.
The [private-details check](scripts/ci/check-private-details.ts) scans committed paths and blobs for home paths, private and link-local IP ranges, internal DNS names, personal email addresses, and common account and project ID formats.
Use reserved example domains for sample addresses and loopback for local services.
A private checkout's CI also rejects references to its own repository slug.
Run `node scripts/ci/check-private-details.ts HEAD` to check a commit locally.
See the [factory reference](scripts/factory/README.md) for the CLI and job internals.
