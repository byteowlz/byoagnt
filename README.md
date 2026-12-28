# byoagnt

Bring your own agent: put a Pi Durable agent behind any web page or app.

- **Host** (`byoagnt/host`): opens a Pi Durable store, serves its Sessions over an authenticated WebSocket and an
  HTTP agent API, runs plain tool packs, and binds OpenAI-compatible models.
- **Client** (`byoagnt/client`): framework-free, no runtime dependencies. Observable Session state with a cached
  transcript, paging, instant send, receipts and reconnect.
- **Conformance** (`packages/conformance`): replays the contract's recorded scenarios against any client or host.

Built against the draft `oqto.session-view` v0 contract, vendored in `contract/`. **Not a stable release**: the
contract and these interfaces may change without notice.

## Install

Needs [Bun](https://bun.sh) 1.4 or newer. Not on npm; pin a commit from Git:

```sh
bun add github:byteowlz/byoagnt#<commit>
```

```ts
import { AgentStore, openAICompatibleModel, serveWebSocket } from "byoagnt/host";
import { SessionClient, webSocketChannel } from "byoagnt/client";
```

## Security

A host has **no per-user authorization and no sandbox**. Whoever holds the bearer secret can do everything the
Session can do, and tool packs run with the host process's authority; their declared permissions are a declaration,
not an enforcement. The WebSocket binding listens on loopback unless remote binding is explicitly allowed, and
refuses foreign browser origins.

## Develop

```sh
just install
just check-all    # contract pin, strict types, lint, hermetic tests, format
```

`just chat` runs a styled chat page with a scripted demo model (`docs/chat-example.md`), `just example` a bare
protocol fixture (`docs/example.md`). Both need `BYOAGNT_SECRET` set privately.

More: `docs/host.md`, `docs/client.md`, `contract/session-view/v0/spec.md`.

## License

MIT, see `LICENSE`. Fonts in `examples/chat/assets` are under the SIL Open Font License
(`examples/chat/assets/LICENSES.txt`).
