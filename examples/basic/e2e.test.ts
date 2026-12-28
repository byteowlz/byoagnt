import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionClient, webSocketChannel } from "@byoagnt/client";
import { secret, socketPeer } from "../../packages/host/test/socket-support";
import { until } from "../../packages/host/test/support";
import { startExample } from "./host";

test("real loopback clients share tools, mid-run reattach, passive writes, abort and restarted dedupe", async () => {
	const storage = mkdtempSync(join(tmpdir(), "byoagnt-e2e-")),
		token = secret();
	let example = await startExample({ storage, secret: token });
	const a = new SessionClient("ses_example"),
		b = new SessionClient("ses_example");
	let pa = await socketPeer(example.binding.url, token),
		pb = await socketPeer(example.binding.url, token);
	try {
		const response = await fetch(example.binding.server.url);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect((await response.text()).includes('type="password"')).toBe(true);
		const js = await fetch(new URL("client.js", example.binding.server.url));
		expect(js.status).toBe(200);
		expect((await js.text()).length).toBeGreaterThan(1000);
		a.connect(webSocketChannel(pa.ws));
		b.connect(webSocketChannel(pb.ws));
		await until(() => a.snapshot.seq > 0 && b.snapshot.seq > 0, "two initial bases");
		a.submit("prompt", "Use echo", "tool-once");
		await until(() => !!b.snapshot.view?.docs["pi.live"]?.run, "shared live run");
		const before = b.snapshot.attachment;
		b.detach();
		b.attach();
		await until(() => !!b.snapshot.attachment && b.snapshot.attachment !== before, "mid-run reattach");
		await until(() => a.snapshot.receipts["tool-once"]?.status === "done", "tool round");
		await until(
			() =>
				b.snapshot.entries.some((e) => e.kind === "pi.tool-result") && !b.snapshot.view?.docs["pi.live"]?.run,
			"shared completed tool result",
		);
		expect(a.snapshot.entries.map((e) => e.kind)).toEqual(b.snapshot.entries.map((e) => e.kind));
		const calls = example.faux.state.callCount;
		a.write("app.note", { text: "passive" }, "note-once");
		await until(() => b.snapshot.entries.some((e) => e.kind === "app.note"), "passive write");
		expect(example.faux.state.callCount).toBe(calls);
		expect(b.snapshot.view?.docs["pi.live"]?.run).toBeUndefined();
		a.submit("prompt", "Wait forever", "wait");
		await until(
			() =>
				((a.snapshot.view?.docs["pi.live"]?.tools ?? []) as { status: string }[]).some(
					(t) => t.status === "running",
				),
			"running wait tool",
		);
		b.submit("follow_up", "Must not run", "queued");
		await until(() => b.snapshot.receipts.queued?.status === "queued");
		a.abort("abort-once");
		await until(
			() =>
				a.snapshot.receipts["abort-once"]?.status === "done" &&
				a.snapshot.receipts.wait?.status === "unanswered" &&
				b.snapshot.receipts.queued?.status === "unanswered",
			"abort receipts",
		);
		const conversation = example.host.conversation.id;
		await example.close();
		await until(() => !a.snapshot.connected && !b.snapshot.connected, "transport end");
		example = await startExample({ storage, secret: token });
		expect(example.host.conversation.id).toBe(conversation);
		pa = await socketPeer(example.binding.url, token);
		pb = await socketPeer(example.binding.url, token);
		a.connect(webSocketChannel(pa.ws));
		b.connect(webSocketChannel(pb.ws));
		await until(() => a.snapshot.seq > 0 && b.snapshot.seq > 0, "resumed clients");
		expect(a.snapshot.gap).toBe(false);
		expect(a.snapshot.entries.filter((e) => e.kind === "app.note")).toHaveLength(1);
		const receipt = await pa.request({
			type: "submit",
			session: "ses_example",
			request_id: "tool-once",
			input: { kind: "prompt", text: "Use echo" },
		});
		expect(receipt.status).toBe("done");
		expect(
			(
				await pa.request({
					type: "submit",
					session: "ses_example",
					request_id: "tool-once",
					input: { kind: "prompt", text: "changed" },
				})
			).code,
		).toBe("request_conflict");
		expect(
			(
				await pb.request({
					type: "write",
					session: "ses_example",
					request_id: "note-once",
					entry: { kind: "app.note", data: { text: "passive" } },
				})
			).status,
		).toBe("done");
		expect(example.faux.state.callCount).toBe(0);
		expect(a.snapshot.entries.filter((e) => e.kind === "pi.user")).toHaveLength(2);
	} finally {
		a.disconnect();
		b.disconnect();
		pa.ws.close();
		pb.ws.close();
		await example.close();
		rmSync(storage, { recursive: true, force: true });
	}
}, 20000);
