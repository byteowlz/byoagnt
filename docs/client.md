# Client core

`@byoagnt/client` is framework-free and has no runtime dependencies. `SessionClient` keeps
one Session's observable state; a UI renders `snapshot.items` and calls methods.

```ts
const client = new SessionClient("ses_chat", {
	host: location.origin, // cache key part
	cache: new IndexedDbCache(), // or MemoryCache, or your own SessionCache
	window: { min: 50 },
	pageSize: 50, // read_entries limit
});
client.subscribe(render);
await client.restore(); // fast start: render the cache now
client.connect(webSocketChannel(socket));
```

## Transcript

`snapshot.items` is the whole transcript the client holds, not the window:

- `{ kind: "earlier" }` first while older entries may exist; `loadEarlier()` reads one page
  per call (`max` = the entry before the oldest held, descending) and follows the cursor with
  the same bounds on later calls until `next` is absent.
- `{ kind: "entry", entry }` in id order. Entries are frozen and shared, never copied.
- `{ kind: "gap", after, upTo }` where a later window did not continue what was held.
  `fillGap(gap)` reads ascending from `after + 1` to `upTo - 1` (the window's `before`) and
  follows the cursor until `next` is absent. A gap is never joined without being filled.
- `{ kind: "pending", request_id, request, receipt? }` last: inputs and writes shown at once
  (instant send) until the entry their receipt names is held, or lies at or below the newest
  id the transcript reaches (a receipt may name an entry below the window; it then sits in the
  earlier range or a gap and shows there once read).

It follows upstream's `ConversationTranscript` rules: a merge only grows the transcript, and
no range is computed from entry ids beyond exclusive bounds. `snapshot.view` stays the exact
wire view, so replay hashes still match.

A cursor refused as `invalid` restarts the read once from the client's own bounds (cursor
lifetime is an open question in the contract). Pages outside their request are refused.

## Cache

`SessionCache` has `load`, `save` and `remove`, keyed by host and Session; each record names
its `store`. A different `store` in `attached` drops the cached transcript. `MemoryCache` is
the default for tests and servers. `IndexedDbCache` is the browser adapter; it seals records
with AES-GCM under a non-extractable key in the same database by default, which keeps copied
profile files unreadable but does not protect against code running in the origin.

Saves are coalesced and serialized; `flush()` resolves when everything so far is written.
Only transcript, request and receipt changes are written, not streamed text.

- **Fast start.** `restore()` shows the cache (`snapshot.cached` until the live base
  arrives). `connect()` attaches with `window.from` = newest held + 1; a `connect()` made
  during `restore()` waits for it.
- **Instant send.** `submit()`, `write()` and `abort()` work offline. Effects wait for the
  matching authenticated `attached` response, then retry with their original ids only on
  their original `store`. Host admission deduplication is not exactly-once external effects.
- **Store replacement.** Pending requests keep local source metadata separately from wire
  frames. On a different store they become `snapshot.uncertain` and remain cached; manual
  `resend`, `query` and reuse of their ids are refused on the replacement. Receipts or entry
  ids from that store cannot settle or hide them. Reconnecting again, even to the old marker,
  does not release quarantine. A new explicit request may target the newly observed store.
- **Unknown provenance.** Legacy requests inherit their cache's known store. A cached
  request without a durable store binding is conservatively uncertain: first send may have
  preceded the last save. This includes persisted `unsent` metadata. In-memory requests
  known never to have been sent may bind on their first attachment. No old effect is guessed
  safe or silently dropped during migration.
- **Purge.** `ended denied`, or `error denied` / `unknown_session` answering one of this
  client's requests, deletes the cache and clears private state. Pending work is not
  cancelled: the local error carries `outcome_unknown: true` when its result was unsettled.
  Late attachment/receipt frames cannot reopen purged state. `purge()` also clears queued
  correlations and observations. Rendering an error or a request source grants nothing.

## Page session

`WebSession` adds the policy a web page wants on top of `SessionClient`: it reconnects with backoff, follows the
host when another Session becomes active (`followMoves`, default on), and resolves `prompt()`, `followUp()`,
`steer()`, `write()` and `abort()` with the request's first receipt. `subscribe()` delivers the page state:
connection `status`, `working`, `transcript` and everything in the Session state.

```ts
const session = new WebSession({
	session: "ses_main",
	open: socketOpener("ws://127.0.0.1:8860/session", token),
});
session.subscribe((state) => render(state));
await session.prompt("Hello");
```
