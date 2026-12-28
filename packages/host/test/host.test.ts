import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOps, type Frame, validFrame } from "@byoagnt/client";
import { AgentHost } from "../src";
import { answer, fixture, until } from "./support";

test("persistent atomic dedupe, conflict, query and passive writes survive reopen", async () => {
	const dir = mkdtempSync(join(tmpdir(), "byoagnt-host-"));
	const s = await fixture([answer("once")], dir);
	let host = s.host;
	try {
		const frames: Frame[] = [];
		let c = host.connect((f) => {
			expect(validFrame(f, "host")).toBe(true);
			frames.push(f);
		});
		const request = (id: string, text: string) =>
			c.request({
				type: "submit",
				id,
				session: "ses_fixture",
				request_id: "once",
				input: { kind: "prompt", text },
			});
		const admitted = await request("c1", "hello");
		expect(admitted.type).toBe("receipt");
		await until(async () => (await host.receipt("once"))?.status === "done");
		expect(s.faux.state.callCount).toBe(1);
		await host.close();
		host = await AgentHost.open(s.options);
		c = host.connect((f) => frames.push(f));
		const replay = await request("c2", "hello");
		expect(replay.status).toBe("done");
		expect((await request("c3", "changed")).code).toBe("request_conflict");
		expect(
			(
				await c.request({
					type: "write",
					id: "c4",
					session: "ses_fixture",
					request_id: "once",
					entry: { kind: "note" },
				})
			).code,
		).toBe("request_conflict");
		expect(
			(await c.request({ type: "receipt_query", id: "c5", session: "ses_fixture", request_id: "once" }))
				.status,
		).toBe("done");
		const write = {
			type: "write",
			session: "ses_fixture",
			request_id: "constructor",
			entry: { kind: "app.note", data: { a: 1, b: 2 } },
		};
		expect((await c.request({ ...write, id: "c6" })).status).toBe("done");
		expect(
			(await c.request({ ...write, id: "c7", entry: { kind: "app.note", data: { b: 2, a: 1 } } })).status,
		).toBe("done");
		await host.close();
		host = await AgentHost.open(s.options);
		c = host.connect((f) => frames.push(f));
		expect((await c.request({ ...write, id: "c8" })).status).toBe("done");
		let value: unknown;
		const observer = host.connect((f) => {
			if (f.type === "view") value = applyOps(value, f.ops);
		});
		await observer.request({ type: "attach", id: "a", v: 0, session: "ses_fixture" });
		expect(
			(value as { entries: { kind: string }[] }).entries.filter((e) => e.kind === "app.note"),
		).toHaveLength(1);
		expect(s.faux.state.callCount).toBe(1);
	} finally {
		await host.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("two connections see one conversation, detach is scoped and limits precede effects", async () => {
	const s = await fixture([]);
	try {
		const frames: Frame[][] = [[], []];
		const a = s.host.connect((f) => frames[0]?.push(f)),
			b = s.host.connect((f) => frames[1]?.push(f));
		const att = await a.request({ type: "attach", id: "a", v: 0, session: "ses_fixture" });
		await b.request({ type: "attach", id: "a", v: 0, session: "ses_fixture" });
		expect((await b.request({ type: "detach", id: "d", attachment: att.attachment })).code).toBe(
			"unknown_attachment",
		);
		expect(
			(
				await a.request({
					type: "write",
					id: "bad",
					session: "ses_fixture",
					request_id: "bad",
					entry: { kind: "pi.user" },
				})
			).code,
		).toBe("invalid");
		expect(
			(
				await a.request({
					type: "submit",
					id: "large",
					session: "ses_fixture",
					request_id: "large",
					input: { kind: "prompt", text: "😀".repeat(20000) },
				})
			).code,
		).toBe("too_large");
		a.close();
		await b.request({
			type: "write",
			id: "w",
			session: "ses_fixture",
			request_id: "w",
			entry: { kind: "app.note" },
		});
		expect(frames[1]?.filter((f) => f.type === "view").length).toBeGreaterThan(1);
		expect(s.faux.state.callCount).toBe(0);
	} finally {
		await s.host.close();
	}
});
