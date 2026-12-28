import { expect, test } from "bun:test";
import type { Frame } from "@byoagnt/client";
import { MalformedRequest } from "../src";
import { answer, callTool, fixture, note, peer, until } from "./support";

const S = "ses_fixture";
const submit = (id: string, requestId: string, text: string, kind = "prompt"): Frame => ({
	type: "submit",
	id,
	session: S,
	request_id: requestId,
	input: { kind, text },
});

test("a reused frame id closes the connection; its attachments end silently", async () => {
	const s = await fixture([]);
	try {
		const a = peer(s.host),
			b = peer(s.host);
		const attached = await b.request({ type: "attach", id: "b1", v: 0, session: S });
		await a.request({ type: "attach", id: "a1", v: 0, session: S });
		const before = b.frames.length;
		await expect(b.request({ type: "detach", id: "b1", attachment: attached.attachment })).rejects.toThrow(
			MalformedRequest,
		);
		expect(b.closed).toBe(1);
		expect(b.reasons).toEqual(["duplicate_id"]);
		// No reply, no detached, no ended: the attachment ends silently.
		expect(b.frames.length).toBe(before);
		// The other connection keeps its attachment and still sees the Session change.
		await a.request(note("after", { n: 1 }));
		expect(a.frames.some((f) => f.type === "view" && f.seq === 2)).toBe(true);
		expect(b.frames.length).toBe(before);
	} finally {
		await s.host.close();
	}
});

test("every id answered, even with an error, is used: reusing it closes", async () => {
	const s = await fixture([]);
	try {
		const a = peer(s.host);
		expect((await a.request({ type: "nonsense", id: "x" })).code).toBe("unsupported");
		expect((await a.request({ type: "attach", id: "y", v: 0, session: "other" })).code).toBe(
			"unknown_session",
		);
		await expect(a.request({ type: "attach", id: "x", v: 0, session: S })).rejects.toMatchObject({
			reason: "duplicate_id",
		});
		expect(a.frames.map((f) => f.id)).toEqual(["x", "y"]);
		// Ids are per connection: another connection may use the same one.
		const b = peer(s.host);
		expect((await b.request({ type: "attach", id: "x", v: 0, session: S })).type).toBe("attached");
	} finally {
		await s.host.close();
	}
});

test("the first receipt reaches other attached connections; a resend is answered only to its sender", async () => {
	const s = await fixture([answer("Seen.")]);
	try {
		const a = peer(s.host),
			b = peer(s.host),
			away = peer(s.host);
		await a.request({ type: "attach", id: "a1", v: 0, session: S });
		await b.request({ type: "attach", id: "b1", v: 0, session: S });
		expect((await a.request(submit("a2", "req-1", "hi"))).status).toBe("placed");
		await until(() => b.frames.some((f) => f.request_id === "req-1" && f.status === "done"), "done on b");
		await s.host.refresh();
		const receipts = (p: ReturnType<typeof peer>) =>
			p.frames.filter((f) => f.type === "receipt").map((f) => [f.status, f.id ?? null]);
		expect(receipts(b)).toEqual([
			["placed", null],
			["done", null],
		]);
		const resend = await a.request(submit("a3", "req-1", "hi"));
		expect(resend.status).toBe("done");
		await s.host.refresh();
		expect(receipts(a)).toEqual([
			["placed", "a2"],
			["done", null],
			["done", "a3"],
		]);
		expect(receipts(b)).toHaveLength(2);
		expect(away.frames).toEqual([]);
	} finally {
		await s.host.close();
	}
});

test("a request settles with no client attached and receipt_query reports it", async () => {
	const s = await fixture([answer("Nobody watched.")]);
	try {
		const a = peer(s.host);
		expect((await a.request(submit("a1", "lonely", "hi"))).type).toBe("receipt");
		a.connection.close();
		const b = peer(s.host);
		let last: Frame | undefined;
		let n = 0;
		await until(async () => {
			last = await b.request({ type: "receipt_query", id: `q${++n}`, session: S, request_id: "lonely" });
			return last.status === "done";
		}, "settled while nobody was attached");
		expect(typeof last?.answer).toBe("number");
	} finally {
		await s.host.close();
	}
});

test("a receipt naming an entry at or below the attachment's before goes out at once", async () => {
	const s = await fixture([]);
	try {
		const a = peer(s.host);
		for (let i = 0; i < 6; i++) await a.request(note(`old${i}`, { i }));
		const old = await a.request({ type: "receipt_query", id: "q0", session: S, request_id: "old0" });
		await a.request({ type: "attach", id: "a1", v: 0, session: S, window: { min: 1, max: 2 } });
		const before = a.view.before as number;
		expect(old.entry as number).toBeLessThanOrEqual(before);
		expect(a.view.entries.some((e) => e.id === old.entry)).toBe(false);
		// Attached now, the entry is below the window and was never delivered here.
		const reply = await a.request({ type: "receipt_query", id: "q1", session: S, request_id: "old0" });
		expect(a.frames.at(-1)).toEqual(reply);
		expect(reply.entry).toBe(old.entry);
		// A receipt naming an entry above before and not delivered still waits.
		const internal = a.connection as unknown as { pushReceipt(receipt: Frame): void };
		internal.pushReceipt({ ...old, request_id: "future", entry: 1e9 });
		expect(a.frames.some((f) => f.request_id === "future")).toBe(false);
	} finally {
		await s.host.close();
	}
});

test("a connection whose request was refused busy does not follow the id another connection reuses", async () => {
	const s = await fixture([
		callTool("gate", { name: "g" }, "call_g"),
		answer("Gate passed."),
		answer("Later."),
	]);
	try {
		const a = peer(s.host),
			watcher = peer(s.host);
		await watcher.request({ type: "attach", id: "w1", v: 0, session: S });
		expect((await a.request(submit("a1", "first", "wait"))).status).toBe("placed");
		await until(
			() =>
				((watcher.view?.docs["pi.live"]?.tools ?? []) as { status: string }[]).some(
					(t) => t.status === "running",
				),
			"gate running",
		);
		expect((await a.request(submit("a2", "reused", "too soon"))).code).toBe("busy");
		s.gate("g").release();
		await until(
			() => watcher.frames.some((f) => f.request_id === "first" && f.status === "done"),
			"first done",
		);
		const b = peer(s.host);
		expect((await b.request(submit("b1", "reused", "now"))).type).toBe("receipt");
		await until(() => b.frames.some((f) => f.request_id === "reused" && f.status === "done"), "reused done");
		await s.host.refresh();
		expect(a.frames.filter((f) => f.request_id === "reused")).toEqual([]);
	} finally {
		await s.host.close();
	}
});
