import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { AgentHost } from "../src";
import { fingerprint, Requests } from "../src/ledger";
import { answer, callTool, fixture, until } from "./support";

test("restart recovers a durable abort intent before admitting work; replay does not abort a later run", async () => {
	const dir = mkdtempSync(join(tmpdir(), "byoagnt-abort-"));
	const s = await fixture(
		[
			callTool("gate", { name: "old" }, "old"),
			callTool("gate", { name: "new" }, "new"),
			answer("new answer"),
		],
		dir,
	);
	let host = s.host;
	try {
		let c = host.connect(() => {});
		await c.request({
			type: "submit",
			id: "1",
			session: "ses_fixture",
			request_id: "old",
			input: { kind: "prompt", text: "old" },
		});
		await until(async () => {
			const view = await host.harness.snapshot(
				(await import("@earendil-works/pi-durable")).LiveDoc,
				host.conversation.id,
				ctx,
			);
			return view?.tools?.some((t) => t.status === "running") ?? false;
		});
		// Cut at the persisted intent boundary, before the abort side effect.
		await host.harness.commit(async (tx) => {
			(await tx.doc(Requests)).records[fingerprint("abort")] = {
				requestId: "abort",
				fingerprint: fingerprint(["abort", null]),
				kind: "abort",
				submission: null,
				abortDone: false,
			};
		}, ctx);
		await host.close();
		host = await AgentHost.open(s.options);
		expect((await host.receipt("abort"))?.status).toBe("done");
		expect((await host.receipt("old"))?.status).toBe("unanswered");
		c = host.connect(() => {});
		await c.request({
			type: "submit",
			id: "2",
			session: "ses_fixture",
			request_id: "new",
			input: { kind: "prompt", text: "new" },
		});
		expect(
			(await c.request({ type: "abort", id: "3", session: "ses_fixture", request_id: "abort" })).status,
		).toBe("done");
		expect((await host.receipt("new"))?.status).toBe("placed");
		s.gate("new").release();
		await until(async () => (await host.receipt("new"))?.status === "done");
	} finally {
		await host.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("tool packs have a bounded setup/teardown lifecycle", async () => {
	const s = await fixture([]);
	await s.host.close();
	let setups = 0,
		teardowns = 0;
	const host = await AgentHost.open({
		...s.options,
		storage: new (await import("@earendil-works/pi-durable")).MemoryStorage(),
		tools: [
			{
				name: "lifecycle",
				permissions: [],
				tools: [],
				setup: () => {
					setups++;
				},
				teardown: () => {
					teardowns++;
				},
			},
		],
	});
	await host.close();
	await host.close();
	expect(setups).toBe(1);
	expect(teardowns).toBe(1);
});
