# Runnable local example

Set BYOAGNT_SECRET privately in the environment (32 random bytes encoded base64url), then run `just example`. It prints only a loopback page URL. Enter the same secret in the password field; it is cleared immediately and never stored by the page. BYOAGNT_STORAGE optionally selects a JSONL directory; the default is target/example-store. Stop with Ctrl-C. This is an explicit foreground example, not an installed desktop service or a global-config installer.

Open two tabs to see one conversation. The first prompt does an echo tool round; the next waits until Abort. Write passive note never calls the model. Detach/Attach resumes retained entries. The session survives stopping and restarting the host.

The page uses native unstyled HTML controls only; there is no CSS, theme, framework or product UI decision. It is a synthetic diagnostic fixture, not a designed surface. The automated proof fetches and builds the page and exercises its exported client/host path over real sockets, but does not claim a browser-render or accessibility audit.

`examples/basic/e2e.test.ts` is the executable walkthrough: two clients, mid-run detach/reattach, tool result, passive write with unchanged model-call count, queued input withdrawn by abort, restart with retained Session, replayed submit/write and changed-content conflict. All sockets, hosts and temporary stores are cleaned up.
