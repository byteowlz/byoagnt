import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry, Frame, View } from "@byoagnt/client";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { type Scenario, verifyHostTrace } from "../../conformance/src";
import { AgentHost, MalformedRequest } from "../src";
import { answer, fixture, note, peer, until } from "./support";

const S = "ses_fixture";

test("receipt updates reach every attached connection, after the entries they name", async () => {
	const s = await fixture([answer("Seen everywhere.")]);
	try {
		const a = peer(s.host),
			b = peer(s.host),
			idle = peer(s.host);
		await a.request({ type: "attach", id: "a1", v: 0, session: S });
		await b.request({ type: "attach", id: "b1", v: 0, session: S });
		const placed = await a.request({
			type: "submit",
			id: "a2",
			session: S,
			request_id: "req-two",
			input: { kind: "prompt", text: "hello" },
		});
		expect(placed.status).toBe("placed");
		await until(() => b.frames.some((f) => f.type === "receipt" && f.status === "done"), "done on b");
		await s.host.refresh();
		const pushed = b.frames.filter((f) => f.type === "receipt");
		expect(pushed.map((f) => [f.request_id, f.status, "id" in f])).toEqual([
			["req-two", "placed", false],
			["req-two", "done", false],
		]);
		// A connection neither attached nor asking hears nothing.
		expect(idle.frames).toEqual([]);
		const transcript = (b.view as View).entries as Entry[];
		const scenario = {
			session: S,
			attachment: "",
			scenario: "two-connections",
			steps: [],
			final_value: null,
			expect: { receipts: { "req-two": ["placed", "done"] }, idle: true },
		} as unknown as Scenario;
		verifyHostTrace(scenario, b.trace, { transcript });
		verifyHostTrace({ ...scenario, expect: { receipts: { "req-two": ["placed", "done"] } } }, a.trace, {
			transcript: (a.view as View).entries as Entry[],
		});
	} finally {
		await s.host.close();
	}
});

test("a receipt naming an entry not yet delivered waits, and later receipts wait behind it", async () => {
	const s = await fixture([]);
	try {
		const a = peer(s.host);
		const attached = await a.request({ type: "attach", id: "a1", v: 0, session: S });
		const internal = a.connection as unknown as { pushReceipt(receipt: Frame): void };
		internal.pushReceipt({
			type: "receipt",
			session: S,
			request_id: "x",
			kind: "prompt",
			status: "placed",
			entry: 1e9,
		});
		internal.pushReceipt({
			type: "receipt",
			session: S,
			request_id: "y",
			kind: "follow_up",
			status: "queued",
		});
		expect(a.frames.filter((f) => f.type === "receipt")).toEqual([]);
		await a.request({ type: "detach", id: "a2", attachment: attached.attachment });
		// With no attachment left nothing can be delivered first: both go out in order.
		expect(a.frames.slice(-3).map((f) => f.request_id ?? f.type)).toEqual(["x", "y", "detached"]);
	} finally {
		await s.host.close();
	}
});

test("the requester hears its receipts while detached", async () => {
	const s = await fixture([answer("Away.")]);
	try {
		const a = peer(s.host);
		await a.request({
			type: "submit",
			id: "a1",
			session: S,
			request_id: "away",
			input: { kind: "prompt", text: "hi" },
		});
		await until(() => a.frames.some((f) => f.request_id === "away" && f.status === "done"), "done");
	} finally {
		await s.host.close();
	}
});

test("read_entries pages with opaque cursors bound to their read", async () => {
	const s = await fixture([]);
	try {
		const a = peer(s.host);
		for (let i = 0; i < 5; i++) await a.request(note(`w${i}`, { i }));
		const first = await a.request({
			type: "read_entries",
			id: "r1",
			session: S,
			order: "ascending",
			limit: 2,
		});
		expect(first.type).toBe("entries");
		expect((first.items as Entry[]).map((e) => (e.data as { i: number }).i)).toEqual([0, 1]);
		expect(first.next).toMatch(/^[A-Za-z0-9_-]+$/);
		const second = await a.request({
			type: "read_entries",
			id: "r2",
			session: S,
			order: "ascending",
			limit: 2,
			cursor: first.next,
		});
		expect((second.items as Entry[]).map((e) => (e.data as { i: number }).i)).toEqual([2, 3]);
		// The same cursor with other bounds or order is not this read's.
		for (const [id, extra] of [
			["r3", { order: "descending" }],
			["r4", { order: "ascending", min: 1 }],
		] as const)
			expect(
				(await a.request({ type: "read_entries", id, session: S, limit: 2, cursor: first.next, ...extra }))
					.code,
			).toBe("invalid");
		const ids = (first.items as Entry[]).map((e) => e.id);
		const bounded = await a.request({
			type: "read_entries",
			id: "r5",
			session: S,
			min: ids[1],
			max: ids[1],
		});
		expect((bounded.items as Entry[]).map((e) => e.id)).toEqual([ids[1] as number]);
		expect(bounded.next).toBeUndefined();
		expect((await a.request({ type: "read_entries", id: "r6", session: S, min: 5, max: 4 })).code).toBe(
			"invalid",
		);
	} finally {
		await s.host.close();
	}
});

test("a page shrinks to fit the frame limit", async () => {
	const s = await fixture([]);
	try {
		const a = peer(s.host);
		const big = "x".repeat(60000);
		for (let i = 0; i < 150; i++) await a.request(note(`big${i}`, { big, i }));
		const page = await a.request({ type: "read_entries", id: "r", session: S, limit: 150 });
		const count = (page.items as Entry[]).length;
		expect(count).toBeGreaterThan(0);
		expect(count).toBeLessThan(150);
		expect(page.next).toBeDefined();
		expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8388608);
	} finally {
		await s.host.close();
	}
}, 30000);

for (const [name, frame] of [
	["a non-object", [1, 2]],
	["a request without id", { type: "attach", v: 0, session: S }],
	["a request with a malformed id", { type: "attach", id: "bad id!", v: 0, session: S }],
	["null", null],
] as const)
	test(`${name} closes the connection without a reply`, async () => {
		const s = await fixture([]);
		try {
			const a = peer(s.host);
			await expect(a.connection.request(frame)).rejects.toBeInstanceOf(MalformedRequest);
			expect(a.closed).toBe(1);
			expect(a.frames).toEqual([]);
		} finally {
			await s.host.close();
		}
	});

test("same content is canonical [kind, payload]; byte limits count UTF-8 bytes", async () => {
	const s = await fixture([answer("ok")]);
	try {
		const a = peer(s.host);
		const submit = (id: string, kind: string, text: string) =>
			a.request({ type: "submit", id, session: S, request_id: "same", input: { kind, text } });
		expect((await submit("s1", "prompt", "hi")).type).toBe("receipt");
		expect((await submit("s2", "prompt", "hi")).type).toBe("receipt");
		expect((await submit("s3", "follow_up", "hi")).code).toBe("request_conflict");
		expect((await submit("s4", "prompt", "hi ")).code).toBe("request_conflict");
		// 11000 three-byte characters: under 32768 characters, over 32768 bytes.
		expect(
			(
				await a.request({
					type: "submit",
					id: "big",
					session: S,
					request_id: "big",
					input: { kind: "follow_up", text: "\u20ac".repeat(11000) },
				})
			).code,
		).toBe("too_large");
		expect((await a.connection.request(note("raw", {}), 262145)).code).toBe("too_large");
		expect(await s.host.record("raw")).toBeUndefined();
	} finally {
		await s.host.close();
	}
});

test("restart keeps the store and the request records; new storage gets a new store", async () => {
	const dir = mkdtempSync(join(tmpdir(), "byoagnt-store-"));
	const s = await fixture([answer("once")], dir);
	let host = s.host;
	try {
		let a = peer(host);
		const first = await a.request({ type: "attach", id: "a1", v: 0, session: S });
		await a.request(note("kept", { v: 1 }));
		await host.close();
		host = await AgentHost.open(s.options);
		a = peer(host);
		const again = await a.request({ type: "attach", id: "a1", v: 0, session: S });
		expect(again.store).toBe(first.store);
		expect((await a.request(note("kept", { v: 1 }, "w2")))?.status).toBe("done");
		expect((await a.request(note("kept", { v: 2 }, "w3")))?.code).toBe("request_conflict");
		expect(a.view.entries.filter((e) => e.kind === "app.note")).toHaveLength(1);
		await host.close();
		host = await AgentHost.open({ ...s.options, storage: new MemoryStorage() });
		a = peer(host);
		const fresh = await a.request({ type: "attach", id: "a1", v: 0, session: S });
		expect(fresh.store).not.toBe(first.store);
	} finally {
		await host.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
