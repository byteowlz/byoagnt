import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryCache, SessionClient, type SessionState, webSocketChannel } from "@byoagnt/client";
import { replayClientState } from "../../packages/conformance/src";
import { secret, socketPeer } from "../../packages/host/test/socket-support";
import { until } from "../../packages/host/test/support";
import { demoReply, SESSION, startChat } from "./host";
import { project } from "./model";

const scenarios = new URL("../../contract/session-view/v0/scenarios/", import.meta.url);
const stateOf = (name: string): SessionState => {
	const scenario = JSON.parse(readFileSync(new URL(`${name}.json`, scenarios), "utf8"));
	return replayClientState(scenario);
};

test("the page view of a captured tool round: prompt, tool with output, answer", () => {
	const view = project(stateOf("tool-round"));
	expect(view.busy).toBe(false);
	expect(view.items.map((i) => i.kind)).toEqual(["user", "tool", "assistant"]);
	expect(view.items[0]).toMatchObject({ text: "Use the echo tool", status: "answered" });
	expect(view.items[1]).toMatchObject({ name: "echo", status: "done", output: "echo:ping" });
	expect(view.items[2]).toMatchObject({ text: "The tool said ping.", streaming: false });
});

test("an aborted run shows the stopped prompt and the failure, and a note stays passive", () => {
	const aborted = project(stateOf("abort"));
	expect(aborted.items[0]).toMatchObject({ kind: "user", status: "stopped: aborted" });
	expect(aborted.items.at(-1)).toMatchObject({ kind: "failure", reason: "aborted" });
	const note = project(stateOf("passive-write"));
	expect(note.items).toEqual([{ kind: "note", key: "e7", text: "the user opened a file" }]);
});

test("every captured scenario projects without throwing and never guesses idleness", () => {
	for (const name of ["prompt-answer", "busy-inputs", "window-resume", "exactly-once", "model-error"]) {
		const state = stateOf(name);
		const view = project(state);
		expect(view.busy).toBe(state.view?.docs["pi.live"]?.run !== undefined);
		expect(view.items.length).toBeGreaterThan(0);
	}
	expect(project(stateOf("model-error")).items.at(-1)).toMatchObject({
		kind: "failure",
		reason: "model_error",
	});
});

test("earlier, missing and pending rows come from the client's transcript", () => {
	const client = new SessionClient("s");
	let attachId = "";
	client.connect({
		send: (f) => {
			if (f.type === "attach") attachId = f.id as string;
		},
		subscribe: () => () => {},
	});
	const entry = (id: number, text: string) => ({
		id,
		conversationId: 1,
		kind: "pi.user",
		model: [{ role: "user", content: text }],
	});
	const base = (attachment: string, entries: ReturnType<typeof entry>[], before: number) => {
		client.attach();
		client.receive({
			type: "attached",
			v: 0,
			id: attachId,
			attachment,
			session: "s",
			store: "st",
			window: { min: 2, max: 4 },
			upstream: { package: "@earendil-works/pi-durable", version: "1.5.2" },
			max_frame_bytes: 8388608,
		});
		client.receive({
			type: "view",
			attachment,
			seq: 1,
			ops: [["r", { conversation: { id: 1 }, entries, before, docs: {} }]],
		});
	};
	base("a1", [entry(5, "five")], 4);
	client.detach();
	base("a2", [entry(9, "nine")], 8);
	client.disconnect();
	client.submit("prompt", "not sent yet", "p1");
	const view = project(client.snapshot);
	expect(view.items.map((i) => i.kind)).toEqual(["earlier", "user", "missing", "user", "user"]);
	expect(view.items[2]).toMatchObject({ after: 5, upTo: 9, loading: false });
	expect(view.items.at(-1)).toMatchObject({ text: "not sent yet", pending: true, status: "waiting to send" });
});

test("the demo model rules", () => {
	const user = (content: string) => [{ role: "user", content }];
	const call = (m: ReturnType<typeof demoReply>) => m.content.find((b) => b.type === "toolCall");
	expect(call(demoReply(user("echo hi there"), 1))).toMatchObject({
		name: "echo",
		arguments: { text: "hi there" },
	});
	expect(call(demoReply(user("Count to 99"), 2))).toMatchObject({ name: "count", arguments: { to: 20 } });
	expect(call(demoReply(user("please wait"), 3))).toMatchObject({ name: "wait" });
	expect(call(demoReply(user("hello"), 4))).toBeUndefined();
	// Tool call ids stay unique across host restarts, which reset the call counter.
	expect(call(demoReply(user("echo a"), 1))?.id).not.toBe(call(demoReply(user("echo a"), 1))?.id);
	const after = demoReply(
		[{ role: "toolResult", toolName: "echo", content: [{ type: "text", text: "hi" }] }],
		5,
	);
	expect(after.content).toEqual([{ type: "text", text: "The echo tool returned: hi" }]);
	const steered = demoReply(
		[
			{ role: "user", content: "count to 2" },
			{ role: "assistant", content: [] },
			{ role: "toolResult", toolName: "count", content: [{ type: "text", text: "1 2" }] },
			{ role: "user", content: "mention the total" },
		],
		6,
	);
	expect(steered.content).toEqual([
		{ type: "text", text: 'The count tool returned: 1 2. You added while it ran: "mention the total".' },
	]);
});

test("served page, assets and a live chat over a real loopback socket", async () => {
	const storage = mkdtempSync(join(tmpdir(), "byoagnt-chat-")),
		token = secret();
	const chat = await startChat({ storage, secret: token, tokensPerSecond: 2000 });
	const cache = new MemoryCache();
	const client = new SessionClient(SESSION, { host: "chat-test", cache });
	const second = new SessionClient(SESSION);
	const peer = await socketPeer(chat.binding.url, token);
	const peer2 = await socketPeer(chat.binding.url, token);
	try {
		const base = chat.binding.server.url;
		const page = await fetch(base);
		const csp = page.headers.get("content-security-policy") ?? "";
		expect(csp).toContain("style-src 'self'");
		expect(csp).toContain("font-src 'self'");
		expect(csp).not.toContain("unsafe-inline");
		const html = await page.text();
		expect(html).toContain('type="password"');
		expect(html).not.toContain("style=");
		for (const path of [
			"app.js",
			"styles.css",
			"schemes.css",
			"fonts/geo.ttf",
			"fonts/inter-400.woff2",
			"persona.json",
		])
			expect((await fetch(new URL(path, base))).status).toBe(200);
		expect((await fetch(new URL("../host.ts", base))).status).toBe(404);

		client.connect(webSocketChannel(peer.ws));
		second.connect(webSocketChannel(peer2.ws));
		await until(() => client.snapshot.seq > 0 && second.snapshot.seq > 0, "attached");
		client.submit("prompt", "count to 3", "count-1");
		await until(() => project(client.snapshot).busy, "run starts");
		client.submit("follow_up", "echo after", "echo-1");
		await until(() => client.snapshot.receipts["echo-1"]?.status === "done", "follow-up answered");
		const view = project(client.snapshot);
		expect(view.busy).toBe(false);
		const tools = view.items.filter((i) => i.kind === "tool");
		expect(tools.map((t) => [t.name, t.status, t.output])).toEqual([
			["count", "done", "1 2 3"],
			["echo", "done", "after"],
		]);
		expect(view.items.filter((i) => i.kind === "user").map((u) => u.status)).toEqual([
			"answered",
			"answered",
		]);
		// A second tab sees the receipts of a message sent from the first one settle.
		await until(
			() =>
				project(second.snapshot).items.filter((i) => i.kind === "user" && i.status === "answered").length ===
				2,
			"answered in the second tab",
		);
		// Reload: a new client from the same cache shows the conversation before any socket.
		await client.flush();
		const reloaded = new SessionClient(SESSION, { host: "chat-test", cache });
		await reloaded.restore();
		const cachedView = project(reloaded.snapshot);
		expect(cachedView.cached).toBe(true);
		expect(cachedView.items.filter((i) => i.kind === "tool").map((t) => t.name)).toEqual(["count", "echo"]);
		const peer3 = await socketPeer(chat.binding.url, token);
		reloaded.connect(webSocketChannel(peer3.ws));
		await until(() => reloaded.snapshot.seq > 0, "reattached");
		expect(reloaded.snapshot.gap).toBe(false);
		expect(reloaded.snapshot.entries.length).toBe(client.snapshot.entries.length);
		reloaded.disconnect();
		peer3.ws.close();
	} finally {
		client.disconnect();
		second.disconnect();
		peer.ws.close();
		peer2.ws.close();
		await chat.close();
		rmSync(storage, { recursive: true, force: true });
	}
}, 25000);

test("demo tools: a native part, a fallback part, a chart image, and no client-forged parts", async () => {
	const storage = mkdtempSync(join(tmpdir(), "byoagnt-chat-")),
		token = secret();
	const chat = await startChat({ storage, secret: token, tokensPerSecond: 2000 });
	const client = new SessionClient(SESSION);
	const peer = await socketPeer(chat.binding.url, token);
	try {
		client.connect(webSocketChannel(peer.ws));
		await until(() => client.snapshot.seq > 0, "attached");
		client.submit("prompt", "show the rollout form", "form-1");
		await until(() => client.snapshot.receipts["form-1"]?.status === "done", "form answered");
		client.submit("prompt", "dashboard please", "dash-1");
		await until(() => client.snapshot.receipts["dash-1"]?.status === "done", "dashboard answered");
		client.submit("prompt", "draw a chart", "chart-1");
		await until(() => client.snapshot.receipts["chart-1"]?.status === "done", "chart answered");
		const parts = client.snapshot.entries.filter((e) => e.kind === "oqto.ui");
		expect(parts).toHaveLength(2);
		const [rollout, dashboard] = parts.map(
			(e) => e.data as { part: { partId: string; body: string }; state: string },
		);
		expect(rollout?.state).toBe("shown");
		expect(rollout?.part.body).toContain("RadioGroup(");
		expect(dashboard?.part.body).toContain("AreaChart(");
		expect(
			project(client.snapshot)
				.items.filter((i) => i.kind === "note")
				.map((n) => n.text.split("\n")[0]),
		).toEqual(["== Release 0.5.12 ==", "== Test health =="]);
		const image = client.snapshot.entries
			.filter((e) => e.kind === "pi.tool-result")
			.flatMap((e) => (e.model as { content: { type: string; mimeType?: string }[] }[])[0]?.content ?? [])
			.find((b) => b.type === "image");
		expect(image?.mimeType).toBe("image/png");
		// A client cannot write a part.
		client.write("oqto.ui", rollout, "forge-1");
		await until(() => client.snapshot.error?.code === "invalid", "forged part refused");
		expect(client.snapshot.entries.filter((e) => e.kind === "oqto.ui")).toHaveLength(2);
	} finally {
		client.disconnect();
		peer.ws.close();
		await chat.close();
		rmSync(storage, { recursive: true, force: true });
	}
}, 25000);
