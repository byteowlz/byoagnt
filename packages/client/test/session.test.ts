import { expect, test } from "bun:test";
import { type Frame, type OrderedChannel, SessionClient } from "../src";

function setup() {
	const sent: Frame[] = [];
	const channel: OrderedChannel = {
		send: (f) => {
			sent.push(f);
		},
		subscribe: () => () => {},
	};
	const client = new SessionClient("s");
	client.connect(channel);
	const attached = (store = "st_test") =>
		client.receive({
			type: "attached",
			id: [...sent].reverse().find((f) => f.type === "attach")?.id,
			v: 0,
			attachment: "att",
			session: "s",
			store,
			window: { min: 1, max: 2 },
			upstream: { package: "@earendil-works/pi-durable", version: "1.5.2" },
			max_frame_bytes: 8388608,
		});
	const base = (ids: number[], before?: number) =>
		client.receive({
			type: "view",
			attachment: "att",
			seq: 1,
			ops: [
				[
					"r",
					{
						conversation: { id: 1 },
						entries: ids.map((id) => ({ id, conversationId: 1, kind: "new.unknown" })),
						docs: { "unknown.doc": { field: true } },
						...(before === undefined ? {} : { before }),
					},
				],
			],
		});
	attached();
	base([1, 2]);
	return { client, sent, channel, attached, base };
}
for (const bad of ["gap", "repeat", "op", "base"])
	test(`reattaches on ${bad}`, () => {
		const s = setup();
		s.client.receive({
			type: "view",
			attachment: "att",
			seq: bad === "gap" ? 3 : bad === "repeat" || bad === "base" ? 1 : 2,
			ops: bad === "op" ? [["a", ["missing"], "x"]] : [],
		});
		expect(s.sent.at(-2)?.type).toBe("detach");
		expect(s.sent.at(-1)?.type).toBe("attach");
		expect(s.client.snapshot.view?.entries.map((e) => e.id)).toEqual([1, 2]);
	});
test("resume joins contiguous ranges; a later window keeps the cache and shows the gap", () => {
	const s = setup();
	s.client.detach();
	s.client.attach();
	expect(s.sent.at(-1)?.window).toEqual({ from: 3 });
	s.attached();
	s.base([3, 4], 2);
	expect(s.client.snapshot.entries.map((e) => e.id)).toEqual([1, 2, 3, 4]);
	expect(s.client.snapshot.gap).toBe(false);
	s.client.detach();
	s.client.attach();
	s.attached();
	s.base([9, 10], 8);
	const state = s.client.snapshot;
	expect(state.entries.map((e) => e.id)).toEqual([1, 2, 3, 4, 9, 10]);
	expect(state.gaps).toEqual([{ kind: "gap", after: 4, upTo: 9 }]);
	expect(state.items.map((i) => (i.kind === "entry" ? i.entry.id : i.kind))).toEqual([
		1,
		2,
		3,
		4,
		"gap",
		9,
		10,
	]);
});
test("reconnect resends unsettled requests unchanged, final receipt settles", () => {
	const s = setup();
	s.client.submit("prompt", "hello", "req");
	s.client.disconnect();
	s.client.connect(s.channel);
	expect(s.sent.at(-1)?.type).toBe("attach");
	s.attached();
	expect(s.sent.findLast((f) => f.type === "submit")).toMatchObject({
		type: "submit",
		request_id: "req",
		input: { kind: "prompt", text: "hello" },
	});
	s.client.receive({
		type: "receipt",
		session: "s",
		request_id: "req",
		kind: "prompt",
		status: "done",
		entry: 1,
		answer: 2,
	});
	s.client.disconnect();
	s.client.connect(s.channel);
	expect(s.sent.at(-1)?.type).toBe("attach");
	expect(() => s.client.resend("req")).toThrow();
});
test("observers cannot mutate retained state", () => {
	const s = setup();
	let count = 0;
	const stop = s.client.subscribe((state) => {
		count++;
		state.entries.length = 0;
	});
	expect(s.client.snapshot.entries.length).toBe(2);
	stop();
	expect(count).toBe(1);
});
test("repeated attach retires the old attachment; pending attach is not duplicated", () => {
	const s = setup();
	s.client.attach();
	expect(s.sent.at(-2)?.type).toBe("detach");
	expect(s.sent.at(-1)?.type).toBe("attach");
	const count = s.sent.length;
	s.client.attach();
	expect(s.sent.length).toBe(count);
});
test("definitive refusal is not queried as unsettled, unavailable and unknown remain retryable", () => {
	const s = setup();
	s.client.submit("prompt", "busy", "busy");
	s.client.receive({ type: "error", id: s.sent.at(-1)?.id, code: "busy" });
	s.client.submit("prompt", "unknown outcome", "retry");
	s.client.receive({ type: "error", id: s.sent.at(-1)?.id, code: "unavailable" });
	s.client.disconnect();
	s.client.connect(s.channel);
	expect(s.sent.at(-1)?.type).toBe("attach");
	s.attached();
	expect(s.sent.findLast((f) => f.type === "submit")).toMatchObject({ type: "submit", request_id: "retry" });
	expect(s.sent.filter((f) => f.request_id === "busy")).toHaveLength(1);
	s.client.query("retry");
	s.client.receive({ type: "error", id: s.sent.at(-1)?.id, code: "unknown_request" });
	s.client.resend("retry");
	expect(s.sent.at(-1)?.type).toBe("submit");
	expect(() => s.client.resend("busy")).toThrow();
});
test("retirement is observable; failed attachment reattaches and queries unsettled", () => {
	const s = setup();
	s.client.submit("prompt", "pending", "req");
	s.client.receive({ type: "view", attachment: "att", seq: 2, ops: [], retired: true });
	expect(s.client.snapshot.retired).toBe(true);
	s.client.receive({ type: "ended", attachment: "att", reason: "failed" });
	expect(s.sent.at(-1)?.type).toBe("attach");
	s.attached();
	expect(s.sent.at(-1)).toMatchObject({ type: "receipt_query", request_id: "req" });
});
test("receipt regressions are refused without replacing committed receipt state", () => {
	const s = setup();
	s.client.receive({
		type: "receipt",
		session: "s",
		request_id: "req",
		kind: "prompt",
		status: "done",
		entry: 1,
		answer: 2,
	});
	s.client.receive({ type: "receipt", session: "s", request_id: "req", kind: "prompt", status: "queued" });
	expect(s.client.snapshot.receipts.req?.status).toBe("done");
	expect(s.client.snapshot.error?.code).toBe("invalid");
});
for (const kind of ["submit", "write", "abort"] as const) {
	test(`${kind}: replacement store quarantines the original operation across repeated reconnects`, () => {
		const s = setup();
		const id =
			kind === "submit"
				? s.client.submit("prompt", "private fixture")
				: kind === "write"
					? s.client.write("app.fixture", { text: "private fixture" })
					: s.client.abort();
		s.client.disconnect();
		const before = s.sent.length;
		s.client.connect(s.channel);
		expect(s.sent.slice(before).map((f) => f.type)).toEqual(["attach"]);
		s.attached("st_replacement");
		expect(s.sent.slice(before).map((f) => f.type)).toEqual(["attach"]);
		expect(s.client.snapshot.uncertain).toMatchObject([
			{ request_id: id, source: { state: "uncertain", store: "st_test" } },
		]);
		expect(s.client.snapshot.error?.code).toBe("store_changed_outcome_unknown");
		s.client.receive({
			type: "receipt",
			session: "s",
			request_id: id,
			kind: "prompt",
			status: "done",
			entry: 1,
			answer: 2,
		});
		expect(s.client.snapshot.receipts[id]).toBeUndefined();
		expect(() => s.client.resend(id)).toThrow("unknown");
		expect(() => s.client.query(id)).toThrow("matching store");
		expect(() => s.client.submit("prompt", "cannot overwrite uncertainty", id)).toThrow("unknown");
		s.client.disconnect();
		s.client.connect(s.channel);
		s.attached("st_test"); // Returning to the old marker does not implicitly release quarantine.
		expect(s.sent.slice(before).map((f) => f.type)).toEqual(["attach", "attach"]);
		expect(s.client.snapshot.uncertain).toHaveLength(1);
	});
}

test("late refusal from the old attachment cannot discard quarantined operations", () => {
	const s = setup();
	const id = s.client.submit("prompt", "original");
	const oldRequest = s.sent.at(-1)?.id;
	s.client.receive({ type: "ended", attachment: "att", reason: "failed" });
	s.attached("st_replacement");
	s.client.receive({ type: "error", id: oldRequest, code: "busy" });
	expect(s.client.snapshot.uncertain).toMatchObject([{ request_id: id }]);
	expect(s.client.snapshot.error?.code).toBe("store_changed_outcome_unknown");
});

for (const code of ["denied", "unknown_session"]) {
	test(`${code}: no pending effect escapes before refusal; purge does not claim cancellation`, async () => {
		const s = setup();
		s.client.submit("prompt", "pending");
		s.client.write("app.fixture");
		s.client.abort();
		s.client.disconnect();
		const before = s.sent.length;
		s.client.connect(s.channel);
		const attach = s.sent.at(-1);
		s.client.receive({ type: "error", id: attach?.id, code });
		await s.client.flush();
		expect(s.sent.slice(before).map((f) => f.type)).toEqual(["attach"]);
		expect(s.client.snapshot.store).toBeNull();
		expect(s.client.snapshot.entries).toEqual([]);
		expect(s.client.snapshot.items).toEqual([]);
		expect(s.client.snapshot.error).toMatchObject({ code, outcome_unknown: true });
		s.attached(); // A late successful response must not reopen a refused attachment.
		expect(s.client.snapshot.store).toBeNull();
	});
}

test("a synchronous ordered channel can reply during send", () => {
	let receive: ((f: unknown) => void) | undefined;
	const sent: Frame[] = [];
	const channel: OrderedChannel = {
		subscribe: (fn) => {
			receive = fn;
			return () => {};
		},
		send: (frame) => {
			sent.push(frame);
			if (frame.type === "attach")
				receive?.({
					type: "attached",
					id: frame.id,
					v: 0,
					attachment: "sync",
					session: "s",
					store: "st_test",
					window: { min: 1, max: 2 },
					upstream: { package: "@earendil-works/pi-durable", version: "1.5.2" },
					max_frame_bytes: 8388608,
				});
		},
	};
	const client = new SessionClient("s");
	client.connect(channel);
	client.attach();
	expect(sent.map((f) => f.type)).toEqual(["attach", "detach", "attach"]);
});

test("request ids work without crypto.randomUUID (plain-HTTP pages)", () => {
	const s = setup();
	const original = crypto.randomUUID;
	(crypto as { randomUUID?: unknown }).randomUUID = undefined;
	try {
		const id = s.client.submit("prompt", "hello");
		expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(s.client.write("app.note", { x: 1 })).not.toBe(id);
		expect(s.sent.at(-1)?.type).toBe("write");
	} finally {
		(crypto as { randomUUID?: unknown }).randomUUID = original;
	}
});

test("onMoved notifies once per kit.moved entry that arrives after the first window, never for older ones", () => {
	const s = setup();
	const moves: string[] = [];
	s.client.onMoved((to) => moves.push(to));
	// the first window (ids 1, 2) set the baseline; an old move inside a replaced window would not count either
	// insert at the end of the entries array: "p" = splice (index, delete count, items)
	let length = 2;
	const append = (seq: number, entry: Record<string, unknown>) =>
		s.client.receive({
			type: "view",
			attachment: "att",
			seq,
			ops: [["p", ["entries"], length++, 0, [{ conversationId: 1, ...entry }]]],
		});
	append(2, { id: 3, kind: "new.unknown" });
	expect(moves).toEqual([]);
	append(3, { id: 4, kind: "kit.moved", data: { to: "ses_c7" } });
	append(4, { id: 5, kind: "kit.moved", data: { nope: true } });
	append(5, { id: 6, kind: "new.unknown" });
	expect(moves).toEqual(["ses_c7"]);
});

test("a kit.moved entry already in the first window does not notify", () => {
	const sent: Frame[] = [];
	const client = new SessionClient("s");
	client.connect({
		send: (f) => {
			sent.push(f);
		},
		subscribe: () => () => {},
	});
	const moves: string[] = [];
	client.onMoved((to) => moves.push(to));
	client.receive({
		type: "attached",
		id: sent.find((f) => f.type === "attach")?.id,
		v: 0,
		attachment: "att",
		session: "s",
		store: "st",
		window: { min: 1, max: 2 },
		upstream: { package: "@earendil-works/pi-durable", version: "1.5.2" },
		max_frame_bytes: 8388608,
	});
	client.receive({
		type: "view",
		attachment: "att",
		seq: 1,
		ops: [
			[
				"r",
				{
					conversation: { id: 1 },
					entries: [{ id: 1, conversationId: 1, kind: "kit.moved", data: { to: "old" } }],
					docs: {},
				},
			],
		],
	});
	expect(moves).toEqual([]);
});
