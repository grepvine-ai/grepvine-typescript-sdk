# Contributing to the Grepvine TypeScript SDK

This guide is for people working on `@grepvine/sdk` itself. To use the SDK,
read [`README.md`](README.md).

## Reporting issues and proposing changes

Report bugs and ask for features in GitHub issues. Pull requests are welcome
for the hand-written code, tests, examples and documentation; for anything
larger, open an issue first. The API itself, and so `spec/openapi.json`, is
owned by the Grepvine team: to request an API change, open an issue rather
than editing the snapshot. Report security vulnerabilities privately as
described in [`SECURITY.md`](SECURITY.md), never in a public issue.

Contributions are accepted under the Apache License 2.0, the license of this
repository.

## Layout

| Path                   | Contents                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `spec/openapi.json`    | The full public API contract exported by Grepvine. Never edit it here.                                               |
| `spec/source.json`     | The source repository, commit, operation list and checksum of the snapshot.                                          |
| `sdk-operations.json`  | Where each operation lives on the client. Shared, identical, with the Python SDK.                                    |
| `openapi-ts.config.ts` | Generator configuration.                                                                                             |
| `src/generated`        | Generated client, resource classes, models and transport. Never edit it; regenerate it.                              |
| `src/client.ts`        | `GrepvineClient`: endpoint, authentication, the agent secret exchange, the session, idempotency keys, error mapping. |
| `src/config.ts`        | `Settings`, resolved like `gv`: option, environment variable, configuration file, default.                           |
| `src/retry.ts`         | `RetryPolicy` and the retrying `fetch`.                                                                              |
| `src/paginate.ts`      | `paginate`.                                                                                                          |
| `src/resources.ts`     | `Indexes`, `Documents`, `Search` and `DeviceLogin`: the generated classes plus their helpers.                        |
| `src/errors.ts`        | The error hierarchy and status mapping.                                                                              |
| `tests`                | Vitest suites against a fake `fetch` (`tests/fake.ts`), and optional live tests.                                     |
| `docs`                 | The TypeDoc guide page (`docs/index.md`) and theme (`docs/theme`).                                                   |
| `examples`             | Runnable examples.                                                                                                   |

## Design rules

- The SDK is mostly generated. Hey API generates one class, `GrepvineApi`,
  with a property per resource and a method per operation, from
  `sdk-operations.json`; the models and per-operation types, with their doc
  comments from the spec; and the transport. Methods take one object of the
  API's parameters (`paramsStructure: "flat"`) and return the answer's data,
  throwing on an error answer.
- Paged operations follow the Python SDK. An operation that takes `page` is
  generated as its mapped name plus `Page` (`indexes.listPage`), returning
  one page. When its page holds only `results` and `pagination`, the
  configuration's `node:set:before` hook also gives the class the mapped name
  (`indexes.list`), which goes through every page with `paginate`.
  `tests/coverage.test.ts` fixes both sets of operations.
- Hand-written code is limited to what a generator cannot express: the client
  options and their resolution like `gv`, bearer authentication, the agent
  secret exchange and the login session, retries with stable
  idempotency keys, typed errors, `paginate`, and four helpers on the
  resources they belong to (`indexes.waitUntilReady`,
  `deviceLogin.authorize`, `documents.putMany`, `search.count`). Anything else a caller needs
  is a generated method. Helper names match the Python SDK (`paginate`,
  `wait_until_ready`, `authorize`, `put_many`, `count`).
- The generator configuration presents the spec to the generator without
  changing `spec/openapi.json`: request bodies are inlined so their fields
  become method parameters, the CSRF header is left to the client, and
  `Idempotency-Key` is optional because the client sets one. Operation-based
  type names (`ListIndexesData`) are kept by expressing the map as a custom
  `strategy` rather than `nesting`.
- `tests/coverage.test.ts` checks that `sdk-operations.json` covers every
  operation in `spec/source.json`, and that each mapped method sends its
  operation's request, so a new API operation fails CI until it has an entry.
- `src/index.ts` exports the client, the resource classes, the helpers, the
  errors and every API type under its API name; never the generated
  transport (`createClient`, `client`) or `GrepvineApi`.
- User-facing text (README, `docs/index.md`, doc comments, error messages)
  never mentions how the SDK is built, and never mentions service internals
  such as storage, caches or background maintenance. Errors say what the
  caller can do.
- A client resolves its settings like `gv` and the Python SDK: option, then
  `GREPVINE_*` environment variable, then the configuration file, then the
  default, unless created with `trustEnv: false`; `GrepvineClient.fromEnv()`
  and `GrepvineClient.fromConfig(path)` read one of those sources alone.
  The API key and the agent secret are one credential, taken together from
  the first source that sets either. Environment variables and files are read
  only in Node.js, through `process.getBuiltinModule`, so the package still
  loads in a browser.
- `docs/index.md` is the guide page of the documentation site and mirrors
  `README.md`; change both together.

## Development

From the repository root:

```sh
npm ci
npm run generate
git diff --exit-code -- src/generated
npm run lint
npm test
npm run build
node scripts/check-package.mjs
npm run docs
```

Generation reads the exported snapshot and needs only Node.js. Never edit the
snapshot; the Grepvine team changes the contract. Give a new operation its
place in `sdk-operations.json`, identically in both SDK repositories, or
`null` to keep it out of the SDK, as for the sign-in page's own requests. The
client, models and transport are generated with `@hey-api/openapi-ts@0.99.0`
(types, SDK and Fetch plugins); generation dependencies are development-only.

`scripts/check-package.mjs` packs the package, installs it in a temporary
directory and exercises the public interface from the installed copy.

### Live tests

Optional live tests create and delete a uniquely named index. Set
`GREPVINE_SDK_TEST_ENDPOINT`, `GREPVINE_SDK_TEST_API_KEY` and
`GREPVINE_SDK_TEST_ORGANIZATION`, then run `npm test`. The other suites need
no running service.

### Examples

```sh
export GREPVINE_ORGANIZATION=my-org
export GREPVINE_API_KEY='your-api-key'
# export GREPVINE_API_ENDPOINT=...      # only for a service other than https://api.grepvine.ai
npm run example:ingest-search            # add -- --keep-index to keep the index
npm run example:device-login
```

The ingest example creates a uniquely named index, waits until it is ready,
stores three documents in one batch, searches with and without a metadata filter (three
matches, then two), and requests deletion of its index unless
`--keep-index` is given. The organization must exist, and the key needs
permission to create and delete indexes.

## Documentation site

TypeDoc builds the guide and reference from `src/index.ts`, with
`docs/index.md` as the landing page. The resource classes and models come
with the spec's descriptions. `docs/theme/plugin.mjs` sorts the reference into
Client, Organizations, Indexes, Documents, Search, API keys, Account, Device
login, Errors and Models: a resource class and the request and response types
of its operations go under its resource from `sdk-operations.json`, and a
`@category` tag wins over the source file. It also hides the resources'
constructors. Warnings, including broken links and symbols referenced but not
exported, fail the build; the transport types that public signatures mention
are listed in `typedoc.json` under `intentionallyNotExported`.

```sh
npm run docs
```

Open `docs/_build/index.html`; the directory is git-ignored.

The theme lives in `docs/theme`. Read `docs/theme/README.md` before changing
it.

## Repository automation

The workflows below are run by the Grepvine team.

The `Regenerate and validate SDK` workflow can be triggered manually. It
regenerates from the snapshot, runs tests and builds an installed-package
smoke test, then commits generated changes after the checks pass. Pushes and
pull requests validate reproducibility without committing. Grepvine's manual
`Update SDK snapshots` workflow updates both repositories and requests
regeneration.

The `Build and publish docs` workflow builds the documentation on every pull
request and push to `main` without deploying it. Publishing a GitHub release
(not a pre-release), or running the workflow manually, also deploys the site
to GitHub Pages, so it always documents the latest release. One-time setup: in
the repository's Settings → Pages, set Source to GitHub Actions.

The `Build and publish SDK` workflow runs the same checks, builds the
package, and publishes it to npm. Publishing a GitHub release uploads the
tag's version (`v0.2.0` becomes `0.2.0`) under the `latest` dist-tag, or
`next` for a pre-release. A manual run publishes only a pre-release version
(`0.2.0-rc.1`) under a non-`latest` dist-tag (default `next`), so
`npm install @grepvine/sdk` is unaffected until a final release; install the
candidate with `npm install @grepvine/sdk@next`. Enable `dry_run` to build and
run `npm publish --dry-run` without uploading. Publishing uses npm trusted
publishing from workflow `publish.yml` in the `npm` environment, which
attaches npm provenance; the registry accepts it only when `repository.url`
in `package.json` matches this repository. An `NPM_TOKEN` secret in the `npm`
environment, when set, is a fallback if trusted publishing is unavailable.
