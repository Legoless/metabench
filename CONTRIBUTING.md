# Contributing to Metabench

Bug reports, feature requests, documentation improvements, and pull requests are
welcome. Use [GitHub issues](https://github.com/Legoless/metabench/issues) for
bugs and feature requests. Do not open a public issue for a suspected security
vulnerability; follow [SECURITY.md](SECURITY.md) instead.

## Development setup

Install Node.js 24 or newer and Docker. The full test suite also needs `swift`,
`python3`, and `git` on your `PATH`, and pulls `node:22-slim` automatically.

```sh
git clone https://github.com/Legoless/metabench.git
cd metabench
npm ci
npm run build
```

Use `node bin/metabench.js` directly from the checkout, or run `npm link` to put
`metabench` on your `PATH`.

## Making changes

Keep changes focused and follow the existing TypeScript and file-layout
conventions. Never commit credentials, local `.env` files, or benchmark results.

Benchmarks communicate with Metabench through the shell contract and must not
import from `src/`. Judges must be deterministic. Read
[HARNESS_DOCKER.md](HARNESS_DOCKER.md) and the relevant guides under
[`docs/agents/`](docs/agents/) before changing runner, benchmark, or harness
behavior. Preserve third-party license notices and document new third-party
material in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Verification

Run the relevant checks before opening a pull request:

```sh
npm run typecheck
npm test
npm run test:package
node bin/metabench.js benchmark validate
node bin/metabench.js harness validate
```

When authoring or changing a judge with a reference solution, also grade the
known-good output twice to check determinism:

```sh
METABENCH_TEST_ECHO_ADAPTER=1 node bin/metabench.js run \
  --harness echo --verify-judge --benchmark <suite>/<task>
```

For changes under `docs/`, run the docs checks as well:

```sh
cd docs
npm ci
npm run typecheck
npm test
npm run build
```

## Pull requests

Explain the behavior being changed, link any related issue, and include the
checks you ran. Note any migration, compatibility, or cost implications. Keep
generated output and unrelated cleanup out of the change.

By contributing, you agree that your original contributions are distributed
under Metabench's MIT license. Third-party materials retain their upstream
licenses.
