# Host kit

`AgentHost.open({ session, persona, models, storage, tools })` owns one public Session and one upstream root conversation. `storage` is an upstream Storage or a JSONL directory (fsync enabled); one process may write it. `persona` supplies initial name, prompt and model binding. Existing conversations retain their persisted initial agent choices. The kit does not route models.

`connect(emit, onClose)` returns `request(frame, bytes?)` and `close()`. Each connection can hold multiple independent windowed attachments. Closing it detaches observers without aborting the shared conversation. A request that is not a JSON object, has no valid id, or reuses an id already used on the connection cannot be answered unambiguously: the kit closes the connection through `onClose(reason)` (`malformed` or `duplicate_id`; the WebSocket binding closes with 1008), the connection's attachments end silently (no `detached`, no `ended`) and `request` rejects with `MalformedRequest`. Every id that got a reply counts as used, errors included.

## Store and request records

The request ledger is a session-scoped document in the Session's own storage. It holds the `store` marker, a random id created once with the storage, so `attached.store` changes only when the storage is replaced. Request ids are hashed for document keys: the frame id grammar permits "constructor", but Chord paths refuse it.

Fingerprints (canonical JSON of `[kind, payload]`: submit `[input.kind, input.text]`, write `["write", entry]`, abort `["abort", null]`) and upstream submission ids share one atomic commit. Busy/idle refusals store nothing. Records have no expiry and survive restarts; requests still unsettled at open keep having their changes pushed. A persisted abort intent is completed before restart admission; normal host commands are serialized around abort.

## Receipts

Receipts read committed submission records, never partial text. The reply carries the receipt at that moment, and the same first receipt is pushed to every other attached connection, so every tab sees a message from the start. Every later change goes to every connection attached to the Session and to connections that made (or resent) the request, attached or not. The kit also pushes changes to a connection that asked with `receipt_query`; the contract does not require it. A resend of a known request is answered only to its sender. Status is tracked by the host itself from committed state, so a request settles and `receipt_query` reports it with no client attached.

On a connection with an open attachment, a receipt naming `entry` or `answer` waits until a view frame or entries reply delivered that entry, or the entry is at or below the `before` of one of that connection's open attachments (it is committed and readable with `read_entries`). Waiting receipts keep their order; with no attachment left they all go out.

## Paged reads

`read_entries` maps onto `Conversation.entries()`. Cursors are base64url JSON carrying upstream's scan position and the read's bounds and order; a cursor sent with other bounds or order is refused as `invalid`. Cursors are opaque but not authenticated: a forged one can only scan the same conversation, which the client may read anyway (whole or nothing). A page that would not fit the frame limit is read again with half the limit, down to one entry.

## Limits

Byte limits count UTF-8 bytes. The WebSocket binding passes each message's byte length; a request over 262144 bytes is answered `too_large` before anything is done, and only messages over twice that close the transport (1009).

## Host-originated entries (revision 2.2)

`AgentHost.append(entry, requestId)` writes a passive entry on the host's own behalf, for a
tool or the persona; it is the only way to write `oqto.ui` generative UI parts, which the
contract refuses from clients. It is not a client request (no ledger record, no receipt),
is safe to call from a running tool and resolves once the entry is committed. A later state
of a part is a second entry with the same `partId`.

## Store: several Sessions and character profiles (ADR 0002)

`AgentStore.open({ session, profile, profiles, models, catalog, storage, tools })` owns one
storage and harness and gives out `AgentHost` Sessions: the root Session (the default
character, `profile`) and Sessions made with `create(profileId?)`, each over its own
conversation. A profile is `{ persona, addenda?, tools? }`: the persona's model, its prompt
followed by the addenda, and its packs (`true`/absent all, `false` none, names exactly these).
A Session keeps its profile; `setProfile(id, profile)` reconfigures its live conversations
from their next run on. With `catalog`, every profile's model must be listed there.

The root Session keeps the storage-wide ledger, so a store written by `AgentHost.open()` opens
unchanged; other Sessions keep a conversation-scoped ledger (`history: latest`, `fork:
initial`). `byoagnt.catalog` holds the Sessions and the active one; `activate(session)` writes
the passive `kit.moved` entry `{ to }` into the previously active Session for its clients.
`store.connect()` is one connection across Sessions: frames go to the Session they name,
`detach` to the Session of its attachment, and frame ids stay unique across Sessions.
`info()` reports Sessions, profiles, the model catalog and the tools. HTTP routes are the
application's.

## Ported from Durable Kit

- One owner per store: `owner.lock` with the owner's pid in the storage directory (or `lock`
  when passing a Storage object). A live owner is never taken over; a dead owner's lock is.
  `OwnerConflict` otherwise. Released on close and when opening fails.
- `agentApi(store, { token })`: HTTP agent API (state, send with optional wait for the answer,
  stop, write, list / create / activate conversations), bearer token compared in constant time.
- `loopbackChannel(hostOrStore)`: an in-process ordered channel for tests, agents and tools.
- `sessions({ preview: true })`: each Session with the first line its user wrote.
- Client: `messages(state)` and `working(state)` render Pi Durable conversations.
- `serveWebSocket(hostOrStore, { path, http, sockets })`: a store behind one socket (frames go to
  the Session they name), a configurable contract path, application HTTP routes that receive the
  server (for `requestIP`) and may return undefined for 404, and application WebSockets behind the
  same origin and token checks, each with its own subprotocol.
- Plain tool packs (`plainToolPack`, `plainPackErrors`, `permissionList`): a module with no Pi API
  inside (JSON Schema parameters, an async handler that gets the call's abort signal, a precise
  permission declaration, optional prompt/setup/teardown) becomes a ToolPack; `{ok:false}` results
  become error results.
- `openAICompatibleModels(configs, { piModelsFile })`: OpenAI chat-completions endpoints as pi-ai
  providers in one Models registry, with store catalog entries. Fixed route, redirects denied, no
  retries, a timeout and a max_tokens cap; the key comes from an environment variable or a provider
  of `~/.pi/agent/models.json`, read at startup.
- `storage: { sqlite: path }` opens one SQLite file (the Durable Kit layout `<store>/session.sqlite`);
  `openStorage(spec)` opens any StorageSpec.
- `store.entries(session?, query, limit, cursor)`: a read-only transcript page of one Session
  (undefined: the active one), without activating it.
- `convertDurableKitStore({ dir, session })`: the one-time conversion an application runs: a
  consistent backup beside the store, `importDurableKitStore`, and a receipt
  (`converted-to-byoagnt.json`); `requireConverted(dir)` refuses an unconverted Durable Kit store.

## Tool packs and conformance

A pack's `prompt` becomes a prompt section of its extension, so only characters that have the
pack see it. A pack may carry a ready-made `extension` (its name must be the pack's), installed as is: for
example Pi Durable's code mode, whose prompt section and hidden model tools a tool list would lose.
Profiles select it by the pack name like any other pack.

Tool packs are plain objects: name, pi-schema tools, declared permissions, optional setup and teardown. Declarations grant nothing. Setup must undo its own partial failure. Completed setups are torn down in reverse order after harness close.

`verifyHostTrace(scenario, trace, { transcript, expectedBefore })` in the conformance package checks independent schema validation, exactly one reply, attachment sequencing, atomic ops, receipt transitions, receipts after the entries they name, one store, pages inside their requests, every delivered entry equal to the Session's entry with that id, coverage of the transcript and every known expect field. Trace steps carry their connection (`conn`, default `a`) as scenario steps do: request ids, replies, delivered entries, receipt histories (`receipts_by_conn`) and receipt ordering are checked per connection. A reused id must be followed by a `close` step for that connection with nothing in between, and nothing may follow on it (its attachments end silently); `closed` names the connections the host closed. Bounds and ids are relational: a driver passes the host's own transcript and derives read bounds from what it received. An alternate host can use the same checker; its driver must supply the deterministic scenario model and gates.
