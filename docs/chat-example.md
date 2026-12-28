# Chat example

A minimal chat page on the kit, styled in the byteowlz 2 language. It is an example,
not a product surface.

```sh
export BYOAGNT_SECRET=...   # 32 random bytes, base64url; set it privately
just chat                   # prints the loopback page URL
```

Enter the same secret on the page. It is kept in the tab's sessionStorage, so a reload
reconnects at once; it is gone when the tab closes or on Disconnect. Optional:
`BYOAGNT_STORAGE` (default `target/chat-store`) and `BYOAGNT_PORT`. Add `?min=4` to the page
URL to shrink the window and try the paging rows on a short chat.

## What it shows

- A transcript built from the client's cached transcript: user messages with their receipt
  status, agent text that streams while it is written, tool calls with live output, notes
  and the end of a stopped or failed run.
- **Cache.** The client keeps the Session in IndexedDB (AES-GCM sealed). A reload shows the
  conversation before any frame arrives ("Cached, reconnecting" while the socket is not
  back), then attaches after the newest cached entry and catches up. A new `store` from the
  host drops the cache.
- **Earlier messages.** When the window starts later than the cache, a row at the top loads
  older messages one page per click.
- **Missing messages.** When more happened while away than one window holds, a row marks
  the gap between the cached and the new messages; its button fills it page by page.
- **Instant send.** A sent message appears at once, dimmed, with "sending" or "waiting to
  send"; it is resent unchanged after a reconnect and replaced by the real entry.
- **Every tab.** Receipt status ("working", "answered") shows in every connected tab, also
  for messages sent from another one.
- Working state from `docs["pi.live"].run`, never guessed. While a run works the composer
  offers Steer or Follow-up and a Stop button; queued inputs show as dashed bubbles.
- Save as note: a passive write. It is kept in the Session and never reaches the model.
- Six schemes from the byteowlz 2 data (House Dark, Oqto Dark, Graphite, Tide, Ivory,
  Paper); the choice is kept in localStorage.

## The demo model

Upstream's faux provider with a few rules, so the example needs no credentials or network:
`echo <text>`, `count to <n>` (live tool output), `wait` (runs until Stop), `form` (a
generative UI part in the Oqto profile's core set, written by the host as an `oqto.ui`
entry), `dashboard` (a part with a chart, which clients without charts show as its text
fallback) and `chart` (a tool result with a PNG image). This page shows parts as their
text fallback; the Rust terminal client renders the core set natively. A steer sent
while a tool runs is mentioned in the next reply. To bring a real agent, replace the model
binding in `examples/chat/host.ts`.

## Files

- `model.ts`: pure projection from client state to page items, tested against the
  contract's captured scenarios.
- `app.ts`: renders the projection (rows are rebuilt only when they change) and turns input
  into client calls.
- `host.ts`, `main.ts`: persona, tool pack, demo model, static files, strict CSP.
- `styles.css`, `schemes.css`, `assets/`: byteowlz 2 look; fonts under the OFL
  (`assets/LICENSES.txt`).
