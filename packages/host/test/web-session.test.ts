// WebSession against a real byoagnt AgentStore through an in-process loopback channel (no sockets): prompts and
// receipts, chat messages, following the host's moves, reconnecting after a drop. Faux model, memory storage.
import { afterEach, expect, test } from "bun:test";
import { messages, type OwnedChannel, type Receipt, socketOpener, WebSession } from "@byoagnt/client";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { AgentStore, loopbackChannel, serveWebSocket } from "../src/index";

const open: AgentStore[] = [];
const sessions: WebSession[] = [];
afterEach(async () => {
	for (const s of sessions.splice(0)) s.close();
	for (const s of open.splice(0)) await s.close();
});
const until = async (ok: () => boolean, label: string) => {
	const end = Date.now() + 5000;
	while (Date.now() < end) {
		if (ok()) return;
		await Bun.sleep(5);
	}
	throw new Error(`timed out: ${label}`);
};

async function fixture(answers: string[]) {
	const faux = fauxProvider({ api: "faux-web", provider: "faux" });
	faux.setResponses(answers.map((a) => fauxAssistantMessage(a, { timestamp: 1767225600000 })));
	const models = createModels();
	models.setProvider(faux.provider);
	const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
	let now = 1767225600000;
	const store = await AgentStore.open({
		session: "ses_ada",
		storage: new MemoryStorage(),
		models,
		profile: { persona: { name: "Ada", prompt: "You are Ada.", model } },
		profiles: { bob: { persona: { name: "Bob", prompt: "You are Bob.", model } } },
		now: () => ++now,
		settings: {
			progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
		},
	});
	open.push(store);
	let opened = 0;
	const channels: OwnedChannel[] = [];
	/** One store connection per channel (byoagnt's loopback): ordered, asynchronous, like a socket. */
	const openChannel = async (): Promise<OwnedChannel> => {
		opened++;
		const channel = loopbackChannel(store);
		channels.push(channel);
		return channel;
	};
	return { store, openChannel, opened: () => opened, channels };
}
const web = (f: Awaited<ReturnType<typeof fixture>>, followMoves = true) => {
	const s = new WebSession({
		session: "ses_ada",
		open: f.openChannel,
		followMoves,
		reconnect: { initialMs: 10, maxMs: 40 },
	});
	sessions.push(s);
	return s;
};

test("prompt resolves with its first receipt; messages() shows the exchange; receipts are reported as they change", async () => {
	const f = await fixture(["Hallo, ich bin Ada."]);
	const s = web(f);
	const statuses: string[] = [];
	s.onReceipt((r: Receipt) => statuses.push(r.status));
	await until(() => s.state.attachment !== null, "attached");
	const first = await s.prompt("Hallo!");
	expect(["queued", "placed", "done"]).toContain(first.status);
	await until(() => statuses.includes("done"), "done");
	await until(() => messages(s.state).length === 2, "messages");
	expect(messages(s.state).map((m) => [m.role, m.text, m.final])).toEqual([
		["user", "Hallo!", true],
		["assistant", "Hallo, ich bin Ada.", true],
	]);
});

test("the session follows the host's move to the newly active Session, on a fresh channel", async () => {
	const f = await fixture(["first", "second"]);
	const s = web(f);
	const moves: string[] = [];
	s.onMoved((to) => moves.push(to));
	const seen: string[] = [];
	s.subscribe((state) => seen.push(state.attachment ? "attached" : "detached"));
	await until(() => s.state.attachment !== null, "attached");
	const bob = await f.store.create("bob");
	await f.store.activate(bob.session);
	await until(() => s.session === bob.session && s.state.attachment !== null, "followed");
	expect(moves).toEqual([bob.session]);
	expect(f.opened()).toBe(2);
	await s.prompt("Hi Bob");
	await until(() => messages(s.state).some((m) => m.role === "assistant"), "reply in bob");
	expect((await bob.receipt(Object.keys(s.state.receipts)[0] as string))?.session).toBe(bob.session);
});

test("with followMoves off the move is only reported", async () => {
	const f = await fixture([]);
	const s = web(f, false);
	const moves: string[] = [];
	s.onMoved((to) => moves.push(to));
	await until(() => s.state.attachment !== null, "attached");
	const bob = await f.store.create("bob");
	await f.store.activate(bob.session);
	await until(() => moves.length === 1, "reported");
	await Bun.sleep(30);
	expect(s.session).toBe("ses_ada");
	expect(f.opened()).toBe(1);
});

test("a dropped connection reconnects by itself and the conversation continues", async () => {
	const f = await fixture(["after the drop"]);
	const s = web(f);
	await until(() => s.state.attachment !== null, "attached");
	s.dropConnection();
	await until(() => f.opened() === 2 && s.state.attachment !== null, "reconnected");
	await s.prompt("still there?");
	await until(() => messages(s.state).some((m) => m.text === "after the drop"), "reply");
});

test("page state: connecting, attached, reconnecting after a drop, closed; working while a run goes; transcript is the entries", async () => {
	const f = await fixture(["Eins."]);
	const s = web(f);
	const seen: string[] = [];
	s.subscribe((st) => {
		if (seen.at(-1) !== st.status) seen.push(st.status);
	});
	expect(s.state.view).toBeUndefined();
	await s.attached();
	expect(s.state.status).toBe("attached");
	expect(s.state.view).toBeDefined();
	await s.attached(); // resolves at once when attached
	let wasWorking = false;
	s.subscribe((st) => {
		if (st.working) wasWorking = true;
	});
	await s.prompt("Los");
	await until(() => messages(s.state).some((m) => m.text === "Eins." && m.final), "answered");
	expect(wasWorking).toBe(true);
	await until(() => !s.state.working, "idle again");
	expect(s.state.transcript).toBe(s.state.entries);
	s.dropConnection();
	await until(() => s.state.status === "reconnecting", "reconnecting");
	await s.attached();
	s.close();
	expect(s.state.status).toBe("closed");
	expect(seen).toEqual(["connecting", "attached", "reconnecting", "attached"]);
});

test("socketOpener: a page on byoagnt's socket binding, token as subprotocol; refused tokens retry", async () => {
	const f = await fixture(["Über den Socket."]);
	const secret = "page-token-0123456789abcdef0123456789";
	const binding = serveWebSocket(f.store, { secret });
	try {
		const bad = new WebSession({
			session: "ses_ada",
			open: socketOpener(binding.url, "wrong-token-0123456789abcdef01234567"),
			reconnect: { initialMs: 10, maxMs: 20 },
		});
		sessions.push(bad);
		await Bun.sleep(80);
		expect(bad.state.status).toBe("connecting");
		bad.close();
		const s = new WebSession({ session: "ses_ada", open: socketOpener(binding.url, secret) });
		sessions.push(s);
		await s.attached();
		await s.prompt("Hallo");
		await until(
			() => messages(s.state).some((m) => m.text === "Über den Socket."),
			"answered over the socket",
		);
	} finally {
		await binding.close();
	}
});
