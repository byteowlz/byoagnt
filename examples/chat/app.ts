// Browser side of the chat example. All Session state comes from the client core; this file
// only renders `project(state)` and turns clicks into client calls. The client caches the
// Session in IndexedDB, so a reload shows the conversation at once and then catches up.
import { IndexedDbCache, SessionClient, type SessionState, webSocketChannel } from "@byoagnt/client";
import { type Item, project } from "./model";

const SCHEMES = [
	["house-dark", "House Dark"],
	["oqto-dark", "Oqto Dark"],
	["oqto-graphite", "Graphite"],
	["oqto-tide", "Tide"],
	["oqto-ivory", "Ivory"],
	["oqto-paper", "Paper"],
] as const;
const SCHEME_KEY = "byoagnt-chat-scheme";
// The secret lives in sessionStorage: this tab only, kept across a reload so the cached
// conversation reconnects at once, gone when the tab closes or on Disconnect.
const SECRET_KEY = "byoagnt-chat-secret";

const $ = <T extends HTMLElement>(id: string) => {
	const el = document.getElementById(id);
	if (!el) throw new Error(`missing #${id}`);
	return el as T;
};
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
	const node = document.createElement(tag);
	if (cls) node.className = cls;
	if (text) node.textContent = text;
	return node;
};

// Scheme picker: the choice is a display preference, kept in localStorage.
const schemeSelect = $<HTMLSelectElement>("scheme");
for (const [id, name] of SCHEMES) schemeSelect.append(new Option(name, id));
const applyScheme = (id: string) => {
	if (!SCHEMES.some(([known]) => known === id)) return;
	document.documentElement.dataset.scheme = id;
	schemeSelect.value = id;
};
try {
	applyScheme(
		new URLSearchParams(location.search).get("scheme") ?? localStorage.getItem(SCHEME_KEY) ?? "house-dark",
	);
} catch {
	applyScheme("house-dark");
}
schemeSelect.onchange = () => {
	applyScheme(schemeSelect.value);
	try {
		localStorage.setItem(SCHEME_KEY, schemeSelect.value);
	} catch {}
};

let session = "ses_chat";
let personaName = "Demo agent";
const persona = fetch("/persona.json")
	.then((r) => r.json())
	.then((p: { session?: string; name?: string; note?: string }) => {
		if (p.name) personaName = p.name;
		$("persona-name").textContent = personaName;
		$("av").textContent = personaName.slice(0, 1).toUpperCase();
		if (p.note) $("persona-note").textContent = p.note;
		if (p.session) session = p.session;
	})
	.catch(() => {});

let client: SessionClient | undefined;
let socket: WebSocket | undefined;
let secret = "";
let wanted = false;
let retry = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let mode: "steer" | "follow_up" = "follow_up";
let lastError = "null";
let restored: Promise<unknown> = Promise.resolve();
let everOpened = false;

function cache() {
	try {
		return new IndexedDbCache();
	} catch {
		return undefined;
	}
}
/** `?min=4` shrinks the window, to try "earlier messages" and "missing messages" on a short chat. */
function windowMin(): number {
	const min = Number(new URLSearchParams(location.search).get("min"));
	return Number.isInteger(min) && min >= 1 && min <= 200 ? min : 50;
}
/** One client per tab: it renders the cache at once, before the socket is even open. */
function ensureClient(): SessionClient {
	if (client) return client;
	const store = cache();
	client = new SessionClient(session, {
		window: { min: windowMin() },
		...(store ? { host: location.origin, cache: store } : {}),
	});
	client.subscribe(render);
	restored = client.restore();
	return client;
}
function remember(value: string) {
	try {
		if (value) sessionStorage.setItem(SECRET_KEY, value);
		else sessionStorage.removeItem(SECRET_KEY);
	} catch {}
}

function open() {
	if (!secret) return;
	clearTimeout(retryTimer);
	const current = ensureClient();
	const url = new URL("/session", location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	const next = new WebSocket(url, ["byoagnt.v0", `bearer.${secret}`]);
	socket = next;
	let opened = false;
	next.onopen = () => {
		opened = true;
		everOpened = true;
		retry = 0;
		current.connect(webSocketChannel(next));
	};
	next.onclose = (event) => void restored.then(() => closed(event));
	const closed = (event: CloseEvent) => {
		if (socket !== next) return;
		current.disconnect();
		const shown = current.snapshot.view !== null || current.snapshot.cached;
		if (!opened && !everOpened && (shown ? retry >= 3 : retry === 0)) {
			// Never accepted on this page: most likely a wrong secret. Ask again instead of retrying;
			// with a cached conversation on screen, only after a few tries.
			secret = "";
			remember("");
			wanted = false;
			showChat(false);
			showConnectError(
				event.code === 1006 || event.code === 1008
					? "The host refused the connection. Check the secret."
					: "Could not reach the host.",
			);
			return;
		}
		if (wanted) {
			retryTimer = setTimeout(open, Math.min(8000, 500 * 2 ** retry++));
		}
	};
	showChat(true);
}

function showChat(on: boolean) {
	$("connect").hidden = on;
	$("chat").hidden = !on;
	$("disconnect").hidden = !on;
	if (on) $<HTMLTextAreaElement>("input").focus();
}
function showConnectError(text: string) {
	const p = $("connect-error");
	p.textContent = text;
	p.hidden = false;
}

$<HTMLFormElement>("connect-form").onsubmit = (event) => {
	event.preventDefault();
	const input = $<HTMLInputElement>("secret");
	secret = input.value.trim();
	input.value = "";
	$("connect-error").hidden = true;
	if (!secret) return;
	remember(secret);
	wanted = true;
	void persona.then(open);
};
$("disconnect").onclick = () => {
	wanted = false;
	secret = "";
	remember("");
	clearTimeout(retryTimer);
	const s = socket;
	socket = undefined;
	client?.disconnect();
	s?.close();
	showChat(false);
	render(client?.snapshot);
};

const input = $<HTMLTextAreaElement>("input");
function send() {
	const text = input.value.trim();
	// Instant send: it shows at once and goes out now or when the socket is back.
	if (!text || !client || !wanted) return;
	const busy = project(client.snapshot).busy;
	client.submit(busy ? mode : "prompt", text);
	input.value = "";
	$("send-error").hidden = true;
}
$<HTMLFormElement>("composer").onsubmit = (event) => {
	event.preventDefault();
	send();
};
input.onkeydown = (event) => {
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
		event.preventDefault();
		send();
	}
};
$("stop").onclick = () => client?.abort();
$("note").onclick = () => {
	const text = input.value.trim();
	if (!text || !client || !wanted) return;
	client.write("app.note", { text });
	input.value = "";
};
for (const radio of document.querySelectorAll<HTMLInputElement>('#modes input[name="mode"]')) {
	radio.onchange = () => {
		mode = radio.value === "steer" ? "steer" : "follow_up";
		render();
	};
}
for (const chip of document.querySelectorAll<HTMLButtonElement>("[data-try]")) {
	chip.onclick = () => {
		input.value = chip.dataset.try ?? "";
		send();
	};
}

function renderItem(item: Item): HTMLLIElement {
	const li = el("li", `msg m-${item.kind}${"pending" in item && item.pending ? " pending" : ""}`);
	li.dataset.key = item.key;
	switch (item.kind) {
		case "user":
			li.append(el("div", "bubble", item.text));
			if (item.status)
				li.append(el("span", `meta${item.status.startsWith("stopped") ? " bad" : ""}`, item.status));
			break;
		case "queued":
			li.append(el("div", "bubble", item.text), el("span", "meta", `queued as ${item.mode}`));
			break;
		case "assistant": {
			const text = el("div", "text", item.text);
			if (item.streaming) text.append(el("span", "caret"));
			li.append(el("span", "who", personaName), text);
			break;
		}
		case "tool": {
			const box = el("div", "tool");
			const head = el("div", "head");
			head.append(
				el("span", "name", item.name),
				el("span", "args", item.input),
				el("span", `state ${item.status}`, item.status),
			);
			box.append(head, el("pre", "out", item.output));
			li.append(box);
			break;
		}
		case "note": {
			const row = el("div", "note");
			row.append(el("b", "", "note"), el("span", "", item.text));
			li.append(row);
			break;
		}
		case "failure":
			li.append(
				item.reason === "aborted"
					? el("div", "stopped", "Run stopped.")
					: el(
							"div",
							"failure",
							`Run failed: ${item.reason.replace("_", " ")}${item.detail ? `. ${item.detail}` : ""}`,
						),
			);
			break;
		case "earlier": {
			const button = el("button", "chip", item.loading ? "Loading..." : "Load earlier messages");
			button.type = "button";
			button.disabled = item.loading;
			button.onclick = () => void client?.loadEarlier().catch(() => {});
			li.append(button);
			break;
		}
		case "missing": {
			const row = el("div", "missing");
			const button = el("button", "chip", item.loading ? "Loading..." : "Load missing messages");
			button.type = "button";
			button.disabled = item.loading;
			const gap = { kind: "gap" as const, after: item.after, upTo: item.upTo };
			button.onclick = () => void client?.fillGap(gap).catch(() => {});
			row.append(el("span", "", "Messages are missing here."), button);
			li.append(row);
			break;
		}
		case "other":
			li.append(el("div", "other", item.label));
			break;
	}
	return li;
}

// Rows are rebuilt only when their content changed; entries never change, so a long cached
// transcript costs one comparison per row on each frame.
let rendered = new Map<string, { json: string; node: HTMLLIElement }>();
let firstKey = "";
function render(state: SessionState | undefined = client?.snapshot) {
	if (!state) return;
	const view = project(state);
	const scroll = $("scroll");
	// A first render (the cache after a reload) opens at the newest message.
	const pinned = rendered.size === 0 || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
	const height = scroll.scrollHeight;
	const next = new Map<string, { json: string; node: HTMLLIElement }>();
	const nodes = view.items.map((item) => {
		const json = JSON.stringify(item);
		const old = rendered.get(item.key);
		const row = old && old.json === json ? old : { json, node: renderItem(item) };
		next.set(item.key, row);
		return row.node;
	});
	rendered = next;
	$("transcript").replaceChildren(...nodes);
	$("empty").hidden = view.items.length > 0 || !(view.attached || view.cached);

	const link = $("link");
	link.className = `pill${view.attached ? (view.busy ? " warn work" : " ok") : view.connected ? "" : wanted ? " warn" : ""}`;
	$("link-text").textContent = view.attached
		? view.busy
			? "Working"
			: "Live"
		: view.connected
			? view.cached
				? "Catching up"
				: "Attaching"
			: wanted
				? view.cached
					? "Cached, reconnecting"
					: "Reconnecting"
				: "Offline";
	$("modes").hidden = !view.busy;
	$("stop").hidden = !view.busy;
	$("hint").hidden = view.busy;
	$("send").textContent = view.busy ? (mode === "steer" ? "Steer" : "Queue") : "Send";
	for (const id of ["send", "note"]) $<HTMLButtonElement>(id).disabled = !wanted;

	const errorKey = JSON.stringify(state.error);
	if (errorKey !== lastError) {
		lastError = errorKey;
		const p = $("send-error");
		p.textContent = view.error ?? "";
		p.hidden = !view.error;
	}
	$("st-session").textContent = session;
	$("st-seq").textContent = `seq ${view.seq}`;
	$("st-entries").textContent = `${view.entryCount} entries${view.cached ? " (cached)" : ""}`;
	$("st-run").textContent = view.busy ? "run working" : "idle";
	// After every layout change (the composer grows while a run works): stay at the newest
	// message, or keep what the reader looks at in place when earlier messages were added above.
	const first = view.items[0]?.key ?? "";
	if (pinned) scroll.scrollTop = scroll.scrollHeight;
	else if (first !== firstKey) scroll.scrollTop += scroll.scrollHeight - height;
	firstKey = first;
}

// A reload of a tab that was connected: show the cached conversation now, then reconnect.
try {
	secret = sessionStorage.getItem(SECRET_KEY) ?? "";
} catch {}
if (secret) {
	wanted = true;
	void persona.then(open);
}
