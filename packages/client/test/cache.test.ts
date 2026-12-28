import { expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import {
	type CacheRecord,
	type Entry,
	type Frame,
	IndexedDbCache,
	MemoryCache,
	type OrderedChannel,
	SessionClient,
	type SessionClientOptions,
} from "../src";

const entry = (id: number, kind = "pi.user"): Entry => ({ id, conversationId: 1, kind, data: { n: id } });
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function harness(options: SessionClientOptions = {}) {
	const sent: Frame[] = [];
	const channel: OrderedChannel = { send: (f) => void sent.push(f), subscribe: () => () => {} };
	const client = new SessionClient("s", { host: "h", pageSize: 2, ...options });
	const last = (type: string) => [...sent].reverse().find((f) => f.type === type) as Frame;
	let seq = 0,
		attachment = "";
	const attached = (store = "st_a") => {
		attachment = `att_${sent.length}`;
		seq = 0;
		client.receive({
			type: "attached",
			id: last("attach").id,
			v: 0,
			attachment,
			session: "s",
			store,
			window: { min: 2, max: 4 },
			upstream: { package: "@earendil-works/pi-durable", version: "1.5.2" },
			max_frame_bytes: 8388608,
		});
	};
	const base = (ids: number[], before?: number) =>
		client.receive({
			type: "view",
			attachment,
			seq: ++seq,
			ops: [
				[
					"r",
					{
						conversation: { id: 1 },
						entries: ids.map((id) => entry(id)),
						docs: {},
						...(before === undefined ? {} : { before }),
					},
				],
			],
		});
	const append = (id: number, index: number) =>
		client.receive({
			type: "view",
			attachment,
			seq: ++seq,
			ops: [["p", ["entries"], index, 0, [entry(id)]]],
		});
	const page = (ids: number[], next?: string) =>
		client.receive({
			type: "entries",
			id: last("read_entries").id,
			session: "s",
			items: ids.map((id) => entry(id)),
			...(next ? { next } : {}),
		});
	const receipt = (request_id: string, status: string, extra: Record<string, unknown> = {}) =>
		client.receive({ type: "receipt", session: "s", request_id, kind: "prompt", status, ...extra });
	return { client, sent, channel, last, attached, base, append, page, receipt };
}
const query = (f: Frame) => {
	const { id: _id, type: _type, session: _session, ...rest } = f;
	return rest;
};

test("fillGap reads ascending from the gap's start and follows the cursor until next is absent", async () => {
	const h = harness();
	h.client.connect(h.channel);
	h.attached();
	h.base([1, 2]);
	h.client.detach();
	h.client.attach();
	h.attached();
	h.base([9, 10], 8);
	expect(h.client.snapshot.gaps).toEqual([{ kind: "gap", after: 2, upTo: 9 }]);
	const done = h.client.fillGap();
	await settle();
	expect(h.client.snapshot.loading.gaps).toBe(1);
	expect(query(h.last("read_entries"))).toEqual({ min: 3, max: 8, order: "ascending", limit: 2 });
	h.page([3, 5], "k1");
	await settle();
	expect(h.client.snapshot.gaps).toEqual([{ kind: "gap", after: 5, upTo: 9 }]);
	expect(query(h.last("read_entries"))).toEqual({
		min: 3,
		max: 8,
		order: "ascending",
		limit: 2,
		cursor: "k1",
	});
	h.page([8]);
	await done;
	const state = h.client.snapshot;
	expect(state.entries.map((e) => e.id)).toEqual([1, 2, 3, 5, 8, 9, 10]);
	expect(state.gap).toBe(false);
	expect(state.loading.gaps).toBe(0);
});

test("an invalid cursor restarts the read from the client's own bounds once", async () => {
	const h = harness();
	h.client.connect(h.channel);
	h.attached();
	h.base([1]);
	h.client.detach();
	h.client.attach();
	h.attached();
	h.base([20], 19);
	const done = h.client.fillGap();
	await settle();
	h.page([2, 3], "stale");
	await settle();
	h.client.receive({ type: "error", id: h.last("read_entries").id, code: "invalid" });
	await settle();
	expect(query(h.last("read_entries"))).toEqual({ min: 4, max: 19, order: "ascending", limit: 2 });
	h.page([19]);
	await done;
	expect(h.client.snapshot.entries.map((e) => e.id)).toEqual([1, 2, 3, 19, 20]);
	expect(h.client.snapshot.gap).toBe(false);
});

test("loadEarlier reads one descending page per call, keeps the cursor, and learns the start", async () => {
	const h = harness();
	h.client.connect(h.channel);
	h.attached();
	h.base([16, 19], 15);
	expect(h.client.snapshot.items[0]).toEqual({ kind: "earlier" });
	let done = h.client.loadEarlier();
	await settle();
	expect(query(h.last("read_entries"))).toEqual({ max: 15, order: "descending", limit: 2 });
	h.page([15, 12], "k1");
	await done;
	expect(h.client.snapshot.earlier).toBe(true);
	done = h.client.loadEarlier();
	await settle();
	expect(query(h.last("read_entries"))).toEqual({ max: 15, order: "descending", limit: 2, cursor: "k1" });
	h.page([7]);
	await done;
	const state = h.client.snapshot;
	expect(state.entries.map((e) => e.id)).toEqual([7, 12, 15, 16, 19]);
	expect(state.earlier).toBe(false);
	expect(state.items[0]).toMatchObject({ kind: "entry" });
});

test("a page outside its request is refused, not merged", async () => {
	const h = harness();
	h.client.connect(h.channel);
	h.attached();
	h.base([16], 15);
	const done = h.client.loadEarlier();
	await settle();
	h.page([20]);
	await expect(done).rejects.toThrow("invalid_page");
	expect(h.client.snapshot.entries.map((e) => e.id)).toEqual([16]);
});

test("fast start: the cache shows at once and attach continues after its newest entry", async () => {
	const cache = new MemoryCache();
	const a = harness({ cache });
	a.client.connect(a.channel);
	a.attached();
	a.base([1, 2]);
	a.append(4, 2);
	await a.client.flush();
	const b = harness({ cache });
	await b.client.restore();
	const restored = b.client.snapshot;
	expect(restored.cached).toBe(true);
	expect(restored.store).toBe("st_a");
	expect(restored.entries.map((e) => e.id)).toEqual([1, 2, 4]);
	b.client.connect(b.channel);
	expect(b.last("attach").window).toEqual({ from: 5 });
	b.attached();
	b.base([], 4);
	expect(b.client.snapshot.cached).toBe(false);
	expect(b.client.snapshot.entries.map((e) => e.id)).toEqual([1, 2, 4]);
	expect(b.client.snapshot.gap).toBe(false);
});

test("connect during restore waits for the cache before attaching", async () => {
	const cache = new MemoryCache();
	const a = harness({ cache });
	a.client.connect(a.channel);
	a.attached();
	a.base([1, 2]);
	await a.client.flush();
	const b = harness({ cache });
	const restoring = b.client.restore();
	b.client.connect(b.channel);
	expect(b.sent).toHaveLength(0);
	await restoring;
	await settle();
	expect(b.last("attach").window).toEqual({ from: 3 });
});

test("a different store drops the cache", async () => {
	const cache = new MemoryCache();
	const a = harness({ cache });
	a.client.connect(a.channel);
	a.attached("st_a");
	a.base([1, 2]);
	await a.client.flush();
	const b = harness({ cache });
	await b.client.restore();
	b.client.connect(b.channel);
	b.attached("st_b");
	b.base([1], undefined);
	await b.client.flush();
	expect(b.client.snapshot.store).toBe("st_b");
	expect(b.client.snapshot.entries.map((e) => e.id)).toEqual([1]);
	const record = (await cache.load({ host: "h", session: "s" })) as CacheRecord;
	expect(record.store).toBe("st_b");
	expect(record.transcript.entries.map((e) => e.id)).toEqual([1]);
});

for (const reason of ["ended denied", "error denied", "error unknown_session"])
	test(`purge on ${reason}`, async () => {
		const cache = new MemoryCache();
		const h = harness({ cache });
		h.client.connect(h.channel);
		h.attached();
		h.base([1, 2]);
		h.client.submit("prompt", "hello", "req");
		await h.client.flush();
		expect(cache.size).toBe(1);
		if (reason === "ended denied")
			h.client.receive({ type: "ended", attachment: h.client.snapshot.attachment, reason: "denied" });
		else
			h.client.receive({
				type: "error",
				id: h.last("submit").id,
				code: reason === "error denied" ? "denied" : "unknown_session",
			});
		await h.client.flush();
		expect(cache.size).toBe(0);
		const state = h.client.snapshot;
		expect(state.entries).toEqual([]);
		expect(state.items).toEqual([]);
		expect(state.store).toBeNull();
	});

test("an error for someone else's request does not purge", async () => {
	const cache = new MemoryCache();
	const h = harness({ cache });
	h.client.connect(h.channel);
	h.attached();
	h.base([1]);
	await h.client.flush();
	h.client.receive({ type: "error", id: "not-mine", code: "unknown_session" });
	await h.client.flush();
	expect(cache.size).toBe(1);
});

test("instant send: pending at once, cached, resent unchanged, replaced by the real entry", async () => {
	const cache = new MemoryCache();
	const a = harness({ cache });
	a.client.connect(a.channel);
	a.attached();
	a.base([1, 2]);
	a.client.disconnect();
	a.client.submit("prompt", "offline hello", "req");
	expect(a.client.snapshot.items.at(-1)).toMatchObject({
		kind: "pending",
		request_id: "req",
		request: { type: "submit", input: { kind: "prompt", text: "offline hello" } },
	});
	await a.client.flush();
	const b = harness({ cache });
	await b.client.restore();
	expect(b.client.snapshot.items.at(-1)).toMatchObject({ kind: "pending", request_id: "req" });
	b.client.connect(b.channel);
	expect(b.sent.map((f) => f.type)).toEqual(["attach"]);
	b.attached();
	expect(b.sent.map((f) => f.type)).toEqual(["attach", "submit", "receipt_query"]);
	expect(b.last("submit")).toMatchObject({ request_id: "req", input: { text: "offline hello" } });
	b.base([], 2);
	b.receipt("req", "placed", { id: b.last("submit").id, entry: 3 });
	// The receipt names entry 3, not held yet: still pending, now with its receipt.
	expect(b.client.snapshot.items.at(-1)).toMatchObject({ kind: "pending", receipt: { status: "placed" } });
	b.append(3, 0);
	const state = b.client.snapshot;
	expect(state.items.some((i) => i.kind === "pending")).toBe(false);
	expect(state.items.at(-1)).toMatchObject({ kind: "entry", entry: { id: 3 } });
	b.receipt("req", "done", { entry: 3, answer: 5 });
	await b.client.flush();
	const record = (await cache.load({ host: "h", session: "s" })) as CacheRecord;
	expect(record.requests).toEqual([]);
	// Receipts stay cached, so a reload still shows how each message ended.
	expect(record.receipts.req?.status).toBe("done");
	expect(record.transcript.entries.map((e) => e.id)).toEqual([1, 2, 3]);
});

test("uncertain provenance survives cached reopen and cannot land on replacement entry ids", async () => {
	const cache = new MemoryCache();
	const a = harness({ cache });
	a.client.connect(a.channel);
	a.attached();
	a.base([1, 2]);
	a.client.submit("prompt", "original", "req");
	a.receipt("req", "placed", { entry: 3 });
	a.client.disconnect();
	a.client.connect(a.channel);
	a.attached("st_b");
	a.base([3, 4]);
	expect(a.client.snapshot.items.at(-1)).toMatchObject({ kind: "pending", request_id: "req" });
	await a.client.flush();
	const b = harness({ cache });
	await b.client.restore();
	b.client.connect(b.channel);
	b.attached("st_b");
	b.base([3, 4]);
	expect(b.sent.map((f) => f.type)).toEqual(["attach"]);
	expect(b.client.snapshot.uncertain).toMatchObject([
		{ request_id: "req", source: { state: "uncertain", store: "st_a" } },
	]);
	expect(b.client.snapshot.items.at(-1)).toMatchObject({ kind: "pending", request_id: "req" });
	b.receipt("req", "done", { entry: 3, answer: 4 });
	expect(b.client.snapshot.receipts.req?.status).toBe("placed");
});

for (const known of [true, false]) {
	test(`legacy pending cache migration with ${known ? "known" : "unknown"} store`, async () => {
		const cache = new MemoryCache();
		const a = harness({ cache });
		if (known) {
			a.client.connect(a.channel);
			a.attached();
		}
		a.client.submit("prompt", "legacy", "req");
		await a.client.flush();
		const record = (await cache.load({ host: "h", session: "s" })) as CacheRecord;
		delete record.sources;
		await cache.save({ host: "h", session: "s" }, record);
		const b = harness({ cache });
		await b.client.restore();
		b.client.connect(b.channel);
		expect(b.sent.map((f) => f.type)).toEqual(["attach"]);
		b.attached();
		if (known) expect(b.last("submit").request_id).toBe("req");
		else {
			expect(b.sent.map((f) => f.type)).toEqual(["attach"]);
			expect(b.client.snapshot.uncertain).toMatchObject([
				{ request_id: "req", source: { state: "uncertain", store: null } },
			]);
		}
	});
}

test("a cached never-bound source is uncertain: first send may have preceded the last save", async () => {
	const cache = new MemoryCache();
	const a = harness({ cache });
	a.client.submit("prompt", "new offline", "req");
	await a.client.flush();
	const b = harness({ cache });
	await b.client.restore();
	b.client.connect(b.channel);
	expect(b.sent.map((f) => f.type)).toEqual(["attach"]);
	b.attached();
	expect(b.sent.map((f) => f.type)).toEqual(["attach"]);
	expect(b.client.snapshot.uncertain).toMatchObject([
		{ request_id: "req", source: { state: "uncertain", store: null } },
	]);
});

test("a settled request stays pending until its entry arrives; terminal without entry is dropped", () => {
	const h = harness();
	h.client.connect(h.channel);
	h.attached();
	h.base([1]);
	h.client.submit("prompt", "a", "a");
	h.client.submit("follow_up", "b", "b");
	h.receipt("a", "done", { entry: 2, answer: 3 });
	h.receipt("b", "unanswered", { reason: "aborted" });
	const pending = h.client.snapshot.items.filter((i) => i.kind === "pending");
	expect(pending.map((p) => p.kind === "pending" && p.request_id)).toEqual(["a"]);
	h.client.disconnect();
	h.client.connect(h.channel);
	expect(h.sent.filter((f) => f.type === "submit")).toHaveLength(2);
});

test("a receipt naming an entry below the window leaves the pending row: the entry is in place", async () => {
	const h = harness();
	h.client.submit("prompt", "long ago", "old");
	h.client.connect(h.channel);
	h.attached();
	h.base([8, 9], 7);
	// The resent request's entry 3 is committed below the window, never delivered here.
	h.receipt("old", "done", { id: h.last("submit").id, entry: 3, answer: 4 });
	let state = h.client.snapshot;
	expect(state.items.some((i) => i.kind === "pending")).toBe(false);
	expect(state.earlier).toBe(true);
	expect(state.receipts.old?.status).toBe("done");
	// Loading earlier entries puts it where it belongs.
	const loading = h.client.loadEarlier();
	h.page([7, 6, 5, 4, 3, 2, 1].slice(0, 2), "more");
	await loading;
	state = h.client.snapshot;
	expect(state.items.some((i) => i.kind === "pending")).toBe(false);
	// A receipt naming an entry above everything held still waits as pending.
	h.client.submit("prompt", "new", "new");
	h.receipt("new", "placed", { id: h.last("submit").id, entry: 10 });
	expect(h.client.snapshot.items.at(-1)).toMatchObject({ kind: "pending", request_id: "new" });
});

test("IndexedDB cache round-trips, purges and keeps records apart per host and Session", async () => {
	const cache = new IndexedDbCache({ factory: new IDBFactory(), encrypt: false });
	const record: CacheRecord = {
		v: 1,
		store: "st_a",
		transcript: { entries: [entry(1)], gaps: [{ after: 1, upTo: 4 }], low: null, tail: 5 },
		requests: [],
		receipts: {},
	};
	await cache.save({ host: "h", session: "s" }, record);
	await cache.save({ host: "other", session: "s" }, { ...record, store: "st_b" });
	expect(await cache.load({ host: "h", session: "s" })).toEqual(record);
	expect((await cache.load({ host: "other", session: "s" }))?.store).toBe("st_b");
	await cache.remove({ host: "h", session: "s" });
	expect(await cache.load({ host: "h", session: "s" })).toBeUndefined();
	expect(await cache.load({ host: "other", session: "s" })).toBeDefined();
	cache.close();
});

test("IndexedDB cache drives a client restart", async () => {
	const factory = new IDBFactory();
	const a = harness({ cache: new IndexedDbCache({ factory, encrypt: false }) });
	a.client.connect(a.channel);
	a.attached();
	a.base([1, 2], 0);
	await a.client.flush();
	const b = harness({ cache: new IndexedDbCache({ factory, encrypt: false }) });
	await b.client.restore();
	expect(b.client.snapshot.entries.map((e) => e.id)).toEqual([1, 2]);
	expect(b.client.snapshot.earlier).toBe(true);
});

test("IndexedDB cache seals records with AES-GCM by default", async () => {
	const factory = new IDBFactory();
	const cache = new IndexedDbCache({ factory });
	const record: CacheRecord = {
		v: 1,
		store: "st_secret_marker",
		transcript: { entries: [entry(1)], gaps: [], low: null, tail: 1 },
		requests: [],
		receipts: {},
	};
	await cache.save({ host: "h", session: "s" }, record);
	expect(await cache.load({ host: "h", session: "s" })).toEqual(record);
	const raw = await new Promise<unknown>((resolve, reject) => {
		const open = factory.open("byoagnt-cache", 1);
		open.onsuccess = () => {
			const get = open.result
				.transaction("records")
				.objectStore("records")
				.get(JSON.stringify(["h", "s"]));
			get.onsuccess = () => resolve(get.result);
			get.onerror = () => reject(get.error);
		};
	});
	expect(raw).toHaveProperty("iv");
	expect(new TextDecoder().decode((raw as { data: ArrayBuffer }).data)).not.toContain("st_secret_marker");
	cache.close();
});
