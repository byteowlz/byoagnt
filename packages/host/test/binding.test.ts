// serveWebSocket over an AgentStore, with what Durable Kit's serveHost offered: a configurable path, application
// HTTP routes that see the server (for example its requestIP), and application sockets behind the same checks.
import { afterEach, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { AgentStore, serveWebSocket } from "../src";
import { connectSocket, secret, socketPeer } from "./socket-support";
import { until } from "./support";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const f of cleanup.splice(0).reverse()) await f();
});

async function store() {
	const faux = fauxProvider({ api: "faux-binding", provider: "faux" });
	faux.setResponses([fauxAssistantMessage("hi from bob", { timestamp: 1767225600000 })]);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
	let now = 1767225600000;
	const s = await AgentStore.open({
		session: "ses_main",
		storage: new MemoryStorage(),
		models,
		profile: { persona: { name: "Ada", prompt: "", model } },
		profiles: { bob: { persona: { name: "Bob", prompt: "", model } } },
		now: () => ++now,
		settings: {
			progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
		},
	});
	cleanup.push(() => s.close());
	return s;
}

test("one socket reaches every Session of a store, on a configured path", async () => {
	const s = await store();
	const bob = await s.create("bob");
	const token = secret();
	const binding = serveWebSocket(s, { secret: token, path: "/agent" });
	cleanup.push(() => binding.close());
	expect(binding.url.endsWith("/agent")).toBe(true);
	const peer = await socketPeer(binding.url, token);
	cleanup.push(() => peer.close());
	expect((await peer.request({ type: "attach", v: 0, session: "ses_main" })).type).toBe("attached");
	expect((await peer.request({ type: "attach", v: 0, session: bob.session })).type).toBe("attached");
	const r = await peer.request({
		type: "submit",
		session: bob.session,
		request_id: "r1",
		input: { kind: "prompt", text: "hi" },
	});
	expect([r.type, r.session]).toEqual(["receipt", bob.session]);
	await until(async () => (await bob.receipt("r1"))?.status === "done", "answered in bob");
});

test("application HTTP routes see the server; undefined means 404", async () => {
	const s = await store();
	const binding = serveWebSocket(s, {
		secret: secret(),
		http: (req, server) =>
			new URL(req.url).pathname === "/ip"
				? Response.json({ ip: server.requestIP(req)?.address ?? null })
				: undefined,
	});
	cleanup.push(() => binding.close());
	const base = binding.url.replace(/^ws/, "http").replace(/session$/, "");
	expect(await (await fetch(`${base}ip`)).json()).toEqual({ ip: "127.0.0.1" });
	expect((await fetch(`${base}other`)).status).toBe(404);
});

test("application sockets sit behind the same token and origin checks, with their own protocol", async () => {
	const s = await store();
	const token = secret();
	const binding = serveWebSocket(s, {
		secret: token,
		sockets: {
			"/echo": {
				protocol: "app.echo.v0",
				handler: {
					open: (ws) => ws.send(JSON.stringify({ opened: ws.data.route })),
					message: (ws, data) => {
						ws.send(`echo:${String(data)}`);
					},
					close: () => {},
				},
			},
		},
	});
	cleanup.push(() => binding.close());
	const url = binding.url.replace(/session$/, "echo");
	const got: string[] = [];
	const ws = connectSocket(url, ["app.echo.v0", `bearer.${token}`]);
	ws.addEventListener("message", (e) => got.push(String(e.data)));
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve(), { once: true });
		ws.addEventListener("error", () => reject(new Error("open failed")), { once: true });
	});
	ws.send("ping");
	await until(() => got.length === 2, "echo");
	expect(got).toEqual([JSON.stringify({ opened: "/echo" }), "echo:ping"]);
	ws.close();
	// without the token, or with the contract protocol instead of the app's, the upgrade is refused
	const refused = async (protocols: string[]) =>
		new Promise<boolean>((resolve) => {
			const bad = connectSocket(url, protocols);
			bad.addEventListener("open", () => {
				bad.close();
				resolve(false);
			});
			bad.addEventListener("error", () => resolve(true));
		});
	expect(await refused(["app.echo.v0"])).toBe(true);
	expect(await refused(["byoagnt.v0", `bearer.${token}`])).toBe(true);
});
