The TypeScript SDK for Grepvine, a search service for large collections of
text: regular-expression and literal search over every line of every
document, with metadata filters and paged results.

```sh
npm install @grepvine/sdk
```

Node.js 22.18 or later, or a modern browser. The package is ESM only and
ships TypeScript declarations; import everything from the package root.

Every API operation is a method of a resource on the client, such as
`client.indexes.list` or `client.search.query`. A method takes one object with
the API's parameters, path, query and body fields alike, and returns the API's
answer with the API's field names, such as `created_at` and `line_number`.
Types are exported under their API names: models such as `Index` and
`QueryResult`, and per-operation types such as `ListIndexesData`.

## Configuration

A client finds its settings the way `gv` does, so after `gv login` the SDK
needs no setup. Each setting comes from the first of:

1. the option passed to `new GrepvineClient(...)`;
2. its environment variable;
3. the configuration file: `$GREPVINE_CONFIG`, else `~/.grepvine/config.yaml`
   when it exists;
4. its default.

| Option         | Environment variable    | Default                          |
| -------------- | ----------------------- | -------------------------------- |
| `apiKey`       | `GREPVINE_API_KEY`      | None.                            |
| `agentSecret`  | `GREPVINE_AGENT_SECRET` | None; see [Agents](#agents).     |
| `endpoint`     | `GREPVINE_API_ENDPOINT` | `https://api.grepvine.ai`        |
| `organization` | `GREPVINE_ORGANIZATION` | None; kept in `client.settings`. |

```ts
import { GrepvineClient } from "@grepvine/sdk";

const client = new GrepvineClient(); // configured like gv
const ci = new GrepvineClient({ apiKey: process.env.CI_GREPVINE_KEY }); // one setting overridden
const fromEnv = GrepvineClient.fromEnv(); // environment variables only
const staging = GrepvineClient.fromConfig("~/.grepvine/staging.yaml"); // one file only
const isolated = new GrepvineClient({ apiKey: "gvk_...", trustEnv: false }); // options only
```

The API key and the agent secret are one credential: both come from the first
of those places that sets either, and a place that sets both is an error.
`GrepvineClient.fromEnv()` takes its settings only from the four environment
variables, and `GrepvineClient.fromConfig(path)` only from that file; a
setting either leaves out takes its default. The configuration file must be
readable only by its owner (`chmod 600`). Environment variables and files are
read only in Node.js; in a browser, pass the options.

The API key is sent as a bearer token. A `GrepvineClient` also takes `timeout`
(the time limit of each attempt, in milliseconds; default 60,000), `retry` (a
`RetryPolicy`) and `fetch` (another `fetch` to send requests with), and so do
`fromEnv` and `fromConfig`.

Every method takes a second argument of request options, such as `signal`, an
`AbortSignal` that cancels the call.

## Organizations

```ts
for await (const org of client.organizations.list()) {
  console.log(org.name, org.role);
}

const org = await client.organizations.get({ organization: "my-org" });
await client.organizations.create({ name: "new-org" });
await client.organizations.transferOwnership({
  organization: "new-org",
  user: "alice",
});
await client.organizations.delete({ organization: "new-org" });

// The last 30 days, by day; add `index` to count one index.
const usage = await client.organizations.usage({
  organization: "my-org",
  resolution: "day",
});
```

Members are managed through `client.organizations.members`:

```ts
const where = { organization: "my-org" };
await client.organizations.members.add({
  ...where,
  user: "alice",
  role: "developer",
});
await client.organizations.members.update({
  ...where,
  user: "alice",
  role: "admin",
});
for await (const member of client.organizations.members.list(where)) {
  console.log(member.user.name, member.role);
}
await client.organizations.members.remove({ ...where, user: "alice" });
```

## Indexes

```ts
await client.indexes.create({
  organization: "my-org",
  name: "my-index",
  description: "# Product docs\n\nEvery guide we publish.", // Markdown, optional
  tags: { team: "search", commit: "3f9c2a1" }, // key/value labels, optional
});
let index = await client.indexes.waitUntilReady({
  organization: "my-org",
  index: "my-index",
  timeout: 60_000, // optional, in milliseconds
});
console.log(index.state, index.document_count, index.tags.commit);

for await (const index of client.indexes.list({
  organization: "my-org",
  prefix: "docs-", // optional
})) {
  console.log(`${index.name}: ${index.document_count} documents`);
}

index = await client.indexes.update({
  organization: "my-org",
  index: "my-index",
  tags: { team: "platform", commit: null }, // set one, remove one
});
await client.indexes.delete({ organization: "my-org", index: "my-index" });
```

A new index is `creating` until it is ready; `waitUntilReady` checks it until
it is, and throws `GrepvineError` if it does not become ready in time or is
being deleted. An index's `description` is Markdown, at most 16,384
characters. `update` changes only the fields you pass: `description` replaces
the current one (an empty string clears it), and `tags` is merged into the
current tags, where a key given as `null` is removed. Changing a description
or tags needs the admin or owner role. Deletion completes in the background.

## Search

```ts
const where = { organization: "my-org", index: "my-index" };

for await (const hit of client.search.query({
  ...where,
  pattern: "TODO|FIXME",
})) {
  console.log(`${hit.key}:${hit.line_number}: ${hit.text}`);
}

for await (const hit of client.search.query({
  ...where,
  pattern: "hello world",
  mode: "literal", // literal text instead of a regular expression
  case_sensitive: false,
  whole_word: true, // literal mode only
  multiline: false, // true lets a match span lines
  filter: "path STARTSWITH 'src/' AND size < 100000",
  lines_before: 2,
  lines_after: 2,
})) {
  for (const line of hit.lines_before ?? []) {
    console.log(`${hit.key}-${line.line_number}-${line.text}`);
  }
  console.log(`${hit.key}:${hit.line_number}:${hit.text}`);
}
```

A result carries the covered `text`, its `line_number`, and the `matches` as
byte offsets within the document. Filters are expressions over document
metadata, such as
`path STARTSWITH 'docs/' AND mtime >= (CURRENT_DATE - INTERVAL '3 days')`.
`documents.putMany` records `path` and `size` metadata on every document it
stores, so filters on those fields work without extra effort.

### Counting and listing matching documents

`search.count` counts what a search matches without returning the matches. It
covers the whole search, however many requests that takes:

```ts
const { total_results, total_documents, groups } = await client.search.count({
  ...where,
  pattern: "TODO",
  prefix: "src/", // only keys under src/
  delimiter: "/", // one group per folder under the prefix
});
console.log(`${total_results} results in ${total_documents} documents`);
for (const group of groups) {
  console.log(`${group.prefix}: ${group.results} in ${group.documents}`);
}
```

Without a `delimiter`, `groups` is empty. To find which documents match, ask
`search.query` for one result per document, the cheapest search that returns
results:

```ts
for await (const hit of client.search.query({
  ...where,
  pattern: "TODO",
  output: "documents",
})) {
  console.log(hit.key);
}
```

`search.queryPage` with `output: "count"` returns one page of a count: its
`total_results` and `total_documents` are final only when
`pagination.has_next` is false, and its `groups` cover that page alone.

### Searching JSON records

In a JSONL document, each line that is one JSON object is a record, and a
search can select records by their fields. Reading them is off by default: turn
it on for an index with `records`, or for one document with the same option of
`putMany` or `put`. `"auto"` reads documents named `.jsonl` or `.ndjson` and
those that open with mostly JSON lines, and `"on"` reads every document.
Documents already stored keep their setting until they are stored again.

```ts
await client.indexes.update({ ...where, records: "auto" });

for await (const hit of client.search.query({
  ...where,
  pattern: "", // every record; a pattern narrows them further
  record_filter: "level = 'error' AND status >= 500",
})) {
  console.log(`${hit.key}:${hit.line_number}: ${hit.text}`);
}
```

`record_filter` has the syntax of `filter`: `filter` chooses documents, and
`record_filter` the lines within them. `search.count` takes it too. It cannot
be combined with `multiline`.

## Documents

```ts
import { paginate } from "@grepvine/sdk";

const where = { organization: "my-org", index: "my-index" };

const results = await client.documents.putMany({
  ...where,
  documents: [
    { key: "notes/today.md", content: "# Today\n", metadata: { team: "docs" } },
    {
      key: "a.txt",
      content: new TextEncoder().encode("alpha"),
      ifNoneMatch: true,
    },
    { key: "logo.png", content: new Blob([png]) },
  ],
});
for (const result of results) {
  if (result.error)
    console.log(`${result.key} was not stored: ${result.error.error}`);
}

const blob = await client.documents.get({ ...where, key: "notes/today.md" });
console.log(await blob.text());
const head = await client.documents.get({
  ...where,
  key: "logo.png",
  Range: "bytes=0-1023",
});

for await (const doc of paginate(client.documents.listPage, {
  ...where,
  prefix: "notes/",
})) {
  console.log(doc.key, doc.content_bytes, doc.searchable);
}

await client.documents.delete({ ...where, key: "notes/today.md" });
await client.documents.deleteBatch({
  ...where,
  objects: [{ key: "a.txt" }, { key: "logo.png" }],
});
```

`putMany` stores any number of documents and returns one `MutationResult` per
document, in input order. Text (a string, or bytes that are valid UTF-8)
travels as NDJSON in batches of up to 2,048 documents and 16 MiB; other
content, or text over 16 MiB, is stored one document at a time. Metadata
values may be strings, numbers, booleans or `Date`s, or values already tagged
as `{ type, value }`; whole numbers are stored as integers, so tag a whole
number meant as a number: `{ type: "number", value: 2 }`. Every document
also gets `path` (its key) and `size` metadata, which your fields override.
Documents may carry up to 64 metadata fields.

Each document is stored on its own. `ifMatch: revision` stores it only if it
still has that revision, and `ifNoneMatch: true` only if it does not exist; a
document whose condition fails is left unchanged and its result carries an
`error` with code `"precondition_failed"`, while the others are stored.

If a request fails after earlier requests got an answer, `putMany` throws
`PartialBatchError`. It has `committed` (the results so far), `failedKeys`
(the documents of the failed request; the service may have stored some of
them), and `pendingKeys` (the documents that were never sent). If the first
request fails, the underlying error is thrown unchanged. To finish an
interrupted call safely, give it an `idempotencyKey` and repeat it with the
same key and documents: the service does not store a document twice.

`documents.put` stores one document from a `Blob` and takes its `metadata` as
an object of plain or tagged values; `documents.putBatch` takes an NDJSON body, sent unchanged.
Documents can be up to 1 GiB. Content that is valid UTF-8 and at most 100 MiB
is searchable; anything else is stored and served but never matched by a
search, which a listing's `searchable` reports.

## Pagination

Every paged list, and `search.query`, comes in two forms. `list` goes through
every result of every page, requesting each page as the loop reaches it.
`documents` has only `listPage`, since its pages also carry
`common_prefixes`.
`search.query` goes through matches or, with `output: "documents"`, matching
documents; `search.count` counts them.

```ts
for await (const index of client.indexes.list({ organization: "my-org" })) {
  // ...
}
```

It follows `pagination.next_page_id` while `pagination.has_next` is true; a
page may be empty while more follow, as a search page that reached the
service's time budget. `amount` (1 to 200) sets how many results each request
asks for. `listPage` (`search.queryPage`) returns one page: its `results` and
a `pagination`, whose `next_page_id` the next call passes as `page`:

```ts
const { results, pagination } = await client.indexes.listPage({
  organization: "my-org",
  amount: 50,
});
const next = await client.indexes.listPage({
  organization: "my-org",
  amount: 50,
  page: pagination.next_page_id,
});
```

A page token is valid for 15 minutes and only with the same parameters,
including `amount`; otherwise the service answers with `InvalidPageError`.
`paginate(method, parameters)` iterates over the results of any `…Page`
method, such as `documents.listPage`, starting from `page` when given.

## Errors

Every error is a `GrepvineError`. Errors from the service are `APIError`
subclasses with `statusCode`, `code`, `reason`, `message`, `requestId`,
`details` and `retryAfter`:

| Error                      | When                                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `InvalidRequestError`      | The request was rejected; fix the input. `InvalidPageError` for a bad page token.                                                                                        |
| `AuthenticationError`      | The API key, agent secret or session is missing or not valid.                                                                                                            |
| `PermissionDeniedError`    | The caller may not perform the action. When the API key lacks a permission, `details` has `{ type: "missing_permission", metadata: { permission } }`; get a key with it. |
| `NotFoundError`            | The resource does not exist or is not visible.                                                                                                                           |
| `ConflictError`            | The request conflicts with the current state, such as creating an index that exists.                                                                                     |
| `PreconditionFailedError`  | An `If-Match` or `If-None-Match` condition failed.                                                                                                                       |
| `PayloadTooLargeError`     | A document or batch is over its size limit.                                                                                                                              |
| `RangeNotSatisfiableError` | A byte range does not overlap the document.                                                                                                                              |
| `RateLimitedError`         | The service kept asking the client to slow down for longer than the client was willing to wait.                                                                          |
| `ServerError`              | The service failed on every attempt.                                                                                                                                     |

`ConfigurationError` means the endpoint is not usable. `TransportError` means
the request could not be delivered, or an attempt outlasted `timeout`.
`PartialBatchError` is described above. A cancelled `signal` throws its
reason unchanged.

The SDK retries on its own: a `429` pauses every request of the client for
the interval the service asks for (with jitter, up to a minute at a time and
ten minutes in total per request), and a `5xx` answer or a connection failure
is retried twice more with a short backoff. Every document write carries an
`Idempotency-Key` that stays the same across retries, so a retried write is
applied once; pass your own as the `"Idempotency-Key"` parameter. Pass
`retry: new RetryPolicy({ ... })` to change these bounds; its durations are in
milliseconds.

## Concurrency and cancellation

Every method returns a `Promise`. A client may be shared by any number of
concurrent calls; a `429` pauses all of them. Methods keep their client when
passed on, as to `paginate`. Pass `signal` to cancel a call, or
`AbortSignal.timeout(ms)` to bound one in total:

```ts
const index = await client.indexes.get(
  { organization: "my-org", index: "my-index" },
  { signal: AbortSignal.timeout(5_000) },
);
```

## API keys

Only a session (see [Account](#account)) can create, list or revoke API keys,
not an API key. A key reaches one organization or every one of the
account's, a list of indexes or all of them, with a set of permissions, until
it expires. A scope field left out sets no limit; `expires_at` is always
given, `null` for a key that never expires. A key never does more than
its account's role allows. The permissions are `search`, `read`, `write`,
`create_index` (needs every index in scope), `manage_index`, and
`manage_members`, `manage_organization` and `manage_agents` (all three need
one organization). A key created with `agent`, the name of an agent of the
key's organization, acts as that agent rather than as the account.

```ts
const created = await client.apiKeys.create({
  name: "ci",
  permissions: ["search", "read", "write"],
  organization: "acme",
  indexes: ["logs"],
  expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(), // at most a year
});
console.log(created.key); // shown only this once

for await (const key of client.apiKeys.list()) {
  console.log(key.name, key.permissions, key.revoked_at ?? "active");
}

await client.apiKeys.revoke({ api_key_id: created.id });
```

`client.connections` lists and revokes the apps a signed-in user connected
through OAuth sign-in, such as MCP clients, with a session too.

## Account

An API key authenticates every call except `register`, `usernameAvailability`
and `login`, which need no credentials.

```ts
const { available } = await client.account.usernameAvailability({
  name: "alice",
});
if (available) {
  await client.account.register({
    name: "alice",
    email: "alice@example.com",
    password,
  });
}

const me = await client.account.me();
await client.account.changePassword({ current_password, new_password });
```

`login` starts a session and keeps it on the client, so later calls use it
instead of an API key until `logout`. In Node.js the client keeps the session
cookie and its CSRF token itself; in a browser the browser keeps the cookie,
a client without an API key sends requests with `credentials: "include"`, and
the service must allow the page's origin.

```ts
const client = new GrepvineClient({ endpoint: "https://grepvine.example.com" });
await client.account.login({ identifier: "alice", password });
const key = await client.apiKeys.create({
  name: "laptop",
  permissions: ["search", "read"],
  expires_at: null, // never expires
});
await client.account.logout();
```

Without a session, `logout` revokes the API key the client uses.

## Device login

A device such as a command-line tool or an agent can get an API key of its
own by having a person approve it. `authorize` starts a login, reports the
code to show through `onCode`, and polls at the service's interval, slowing
down when the service asks, until the key is issued:

```ts
const device = new GrepvineClient(); // no API key needed to start a login
const key = await device.deviceLogin.authorize({
  apiKeyName: "build agent",
  permissions: ["search", "read"], // and optionally agent, organization, indexes, expiresAt
  onCode: ({ verification_uri_complete, user_code }) =>
    console.log(`Open ${verification_uri_complete} and enter ${user_code}`),
  timeout: 5 * 60_000, // optional; by default, until the login expires
});
const client = new GrepvineClient({ apiKey: key.key });
```

The person approving sees the scope the device asks for and may grant a
narrower or wider one, so check what the returned key reaches. A denied login throws `InvalidRequestError` with code `"access_denied"`; one
that expires, or outlasts `timeout`, throws `GrepvineError`. The steps are
also available one at a time: `start({ api_key_name, permissions })`, then
`poll({ device_code })` until it returns the key; until then it throws
`InvalidRequestError` with code `"authorization_pending"` or `"slow_down"`.
The person approving uses a client with a session; `get` shows what the
device asks for, and `approve` grants it, or `scope` instead as a whole:

```ts
await approver.deviceLogin.approve({ user_code: "ABCD-EFGH" }); // or deny(...)
```

## Agents

A job that runs without a person, such as CI, can work as an agent of an
organization with an agent secret (`gvs_...`). Create the secret in the
agent's **Secrets** section in the console, or with `gv agent secret create`;
it is shown once. Pass it as `agentSecret`, or set `GREPVINE_AGENT_SECRET`,
instead of an API key:

```ts
const agent = new GrepvineClient({
  agentSecret: process.env.CI_AGENT_SECRET,
});
for await (const hit of agent.search.query({
  organization: "acme",
  index: "support",
  pattern: "TODO",
})) {
  console.log(`${hit.key}:${hit.line_number}: ${hit.text}`);
}
```

The client exchanges the secret for a short-lived token, exchanges it again
when less than three minutes of its lifetime are left (half, for a token shorter
than six minutes) or after the service refuses it, and sends only the token
with requests. Every attempt of a request, retries included, carries a token
that is still good when it is sent, and a request refused for its token is sent
once more with a new one. Concurrent requests wait for one exchange and share
its outcome; a request that is cancelled stops waiting.

A token the service has not refused can be kept until a minute before it
expires. Renewing a token that can still be kept is one attempt, which does
not wait after a 429 and is limited to the time left until then. If that
attempt fails, requests go on with the current token, also when the failure
comes up to half a minute late; if it fails later, or the service refused the
token meanwhile, the client exchanges again with retries. An exchange with
retries, made in the token's last minute or with no token to keep, throws its
error when it fails. After two renewals in a row failed, requests use the
current token without trying again until its last minute.

A call given its own `fetch` is signed with the current token but goes through
that fetch as it is, without the client's retries: a refusal there throws, and
the next request gets a new token. A secret that is not valid, revoked or
expired, or that belongs to a disabled agent, throws `AuthenticationError` with
code `"invalid_client"`.

The agent does what its permissions allow, in its own organization only. A
request it lacks a permission for throws `PermissionDeniedError` with an
`"agent_missing_permission"` detail naming the permission; ask one of the
agent's managers to grant it.

`client.agents` lists, creates, changes and deletes agents,
`client.agents.managers` adds and removes their managers, and
`client.agents.secrets` lists, creates and revokes their secrets. They take a
signed-in session, or an API key of one organization with the
`manage_agents` permission. An agent's permissions are its ceiling: they stay
within your own, and the key's when a key creates it.

```ts
await client.agents.create({
  organization: "acme",
  name: "ci",
  description: "Searches the support index from CI.",
  indexes: ["support"], // optional; every index when left out
  permissions: ["search", "read"],
});
```

Creating a secret takes a signed-in session. `expires_at` is always given:
at most a year ahead, or `null` for a secret that never expires. The result
carries the secret, shown only this once, and the agent's `client_id`, for
OAuth libraries that ask for a client ID beside the secret:

```ts
const where = { organization: "acme", agent: "ci" };
const created = await client.agents.secrets.create({
  ...where,
  expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(),
});
console.log(created.secret, created.client_id);
```

An agent has at most two active secrets, so one can replace the other: to
rotate, create a second secret, move the job to it, then revoke the first.
Creating a third throws `ConflictError`.

```ts
const { secrets } = await client.agents.secrets.list(where);
await client.agents.secrets.revoke({ ...where, secret_id: secrets[0].id });
```

## Limits worth knowing

- One document: at most 1 GiB, and a single upload must finish within the
  service's request deadline of 35 seconds.
- One batch: at most 2,048 documents and 16 MiB of text.
- Keys: 1 to 1,024 characters. Organization and index names: letters, digits,
  and hyphens, starting with a letter. A name keeps the case it was created
  with, and any spelling that differs only in case refers to the same
  organization or index.
- `lines_before` and `lines_after`: at most 20 each.
- Tags: at most 64 per index. A key is 1 to 128 characters without whitespace
  or control characters; a value is at most 1,024 characters without control
  characters.

## Reference

The reference is organized by resource: {@link GrepvineClient},
{@link paginate} and {@link RetryPolicy} under _Client_, then
{@link Organizations} and {@link Members}, {@link Indexes},
{@link Documents}, {@link Search}, {@link ApiKeys}, {@link Account},
{@link DeviceLogin}, and {@link Agents} with {@link Managers} and
{@link Secrets}, each with the request and response types of its
methods. The _Errors_ start at {@link GrepvineError}, and the _Models_ are
the types the API sends and receives, such as {@link Index} and
{@link QueryResult}.

## License

Licensed under the Apache License 2.0. See `LICENSE` and `NOTICE`.
