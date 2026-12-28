import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { serveWebSocket } from "../src";
import { connectSocket, secret, socketPeer } from "./socket-support";
import { fixture, until } from "./support";

async function upgrade(url: string, headers: Record<string, string> = {}) {
	return fetch(url.replace(/^ws/, "http"), {
		headers: {
			Connection: "Upgrade",
			Upgrade: "websocket",
			"Sec-WebSocket-Version": "13",
			"Sec-WebSocket-Key": randomBytes(16).toString("base64"),
			"Sec-WebSocket-Protocol": "byoagnt.v0",
			...headers,
		},
	});
}
test("upgrade authenticates before frames, enforces origins/URL policy, never echoes bearer", async () => {
	const s = await fixture([]),
		token = secret();
	const binding = serveWebSocket(s.host, { secret: token, allowedOrigins: ["https://allowed.example"] });
	try {
		expect(binding.server.hostname).toBe("127.0.0.1");
		expect((await upgrade(binding.url)).status).toBe(401);
		expect((await upgrade(binding.url, { Authorization: `Bearer ${secret()}` })).status).toBe(401);
		expect(
			(await upgrade(binding.url, { Authorization: `Bearer ${token}`, Origin: "https://other.example" }))
				.status,
		).toBe(403);
		expect((await upgrade(binding.url, { Authorization: `Bearer ${token}`, Origin: "null" })).status).toBe(
			403,
		);
		expect((await upgrade(`${binding.url}?token=refused`, { Authorization: `Bearer ${token}` })).status).toBe(
			400,
		);
		expect(
			(
				await upgrade(binding.url, {
					Authorization: `Bearer ${token}`,
					Origin: "http://rebound.example",
					Host: "rebound.example",
				})
			).status,
		).toBe(403);
		for (const Origin of [binding.server.url.origin, "https://allowed.example"]) {
			const peer = await socketPeer(binding.url, token, { Origin });
			expect(peer.ws.protocol).toBe("byoagnt.v0");
			expect((await peer.request({ type: "attach", v: 0, session: "ses_fixture" })).type).toBe("attached");
			await peer.close();
		}
		const ws = connectSocket(binding.url, ["byoagnt.v0"], { Authorization: `Bearer ${token}` });
		await new Promise<void>((resolve, reject) => {
			ws.onopen = () => resolve();
			ws.onerror = () => reject(new Error("Header auth failed"));
		});
		expect(ws.protocol).toBe("byoagnt.v0");
		ws.close();
	} finally {
		await binding.close();
		await s.host.close();
	}
});
test("connection and attachment limits; disconnect does not abort Session", async () => {
	const s = await fixture([]),
		token = secret();
	const binding = serveWebSocket(s.host, { secret: token, maxConnections: 1 });
	try {
		const peer = await socketPeer(binding.url, token);
		expect((await upgrade(binding.url, { Authorization: `Bearer ${token}` })).status).toBe(503);
		for (let i = 0; i < 8; i++)
			expect((await peer.request({ type: "attach", v: 0, session: "ses_fixture" })).type).toBe("attached");
		expect((await peer.request({ type: "attach", v: 0, session: "ses_fixture" })).code).toBe("too_large");
		await peer.close();
		await until(async () => {
			const p = await socketPeer(binding.url, token);
			await p.close();
			return true;
		});
		const next = await socketPeer(binding.url, token);
		expect(
			(
				await next.request({
					type: "write",
					session: "ses_fixture",
					request_id: "w",
					entry: { kind: "app.note" },
				})
			).status,
		).toBe("done");
		await next.close();
		expect(s.faux.state.callCount).toBe(0);
	} finally {
		await binding.close();
		await s.host.close();
	}
});
for (const [name, payload, want] of [
	["binary", new Uint8Array([1]), 1003],
	["malformed", "{", 1007],
	["oversized", "x".repeat(2 * 262144 + 1), 1009],
	["non-object", "[1]", 1008],
	["id-less", JSON.stringify({ type: "attach", v: 0, session: "ses_fixture" }), 1008],
] as const)
	test(`closes ${name} messages`, async () => {
		const s = await fixture([]),
			binding = serveWebSocket(s.host, { secret: secret() });
		try {
			// A fresh token is passed only in a header, never in the URL.
			await binding.close();
			const token = secret(),
				active = serveWebSocket(s.host, { secret: token });
			try {
				const peer = await socketPeer(active.url, token);
				const code = new Promise<number>((resolve) =>
					peer.ws.addEventListener("close", (event) => resolve(event.code), { once: true }),
				);
				peer.ws.send(payload);
				expect(await code).toBe(want);
			} finally {
				await active.close();
			}
		} finally {
			await binding.close();
			await s.host.close();
		}
	});
test("a request over the contract limit is answered too_large, counted in UTF-8 bytes", async () => {
	const s = await fixture([]),
		token = secret(),
		binding = serveWebSocket(s.host, { secret: token });
	try {
		const peer = await socketPeer(binding.url, token);
		// 140000 two-byte characters: under 262144 characters, over 262144 bytes.
		const reply = await peer.request({
			type: "attach",
			v: 0,
			session: "ses_fixture",
			pad: "\u00e9".repeat(140000),
		});
		expect(reply.code).toBe("too_large");
		expect(peer.closed).toBe(false);
		await peer.close();
	} finally {
		await binding.close();
		await s.host.close();
	}
});
test("pending request budget closes rather than silently dropping frames", async () => {
	const s = await fixture([]),
		token = secret(),
		binding = serveWebSocket(s.host, { secret: token, maxPendingRequests: 1 });
	let release = () => {};
	const barrier = new Promise<void>((resolve) => {
		release = resolve;
	});
	const blocked = s.host.run(() => barrier);
	try {
		const peer = await socketPeer(binding.url, token);
		const code = new Promise<number>((resolve) =>
			peer.ws.addEventListener("close", (e) => resolve(e.code), { once: true }),
		);
		peer.ws.send(JSON.stringify({ type: "attach", id: "one", v: 0, session: "ses_fixture" }));
		peer.ws.send(JSON.stringify({ type: "attach", id: "two", v: 0, session: "ses_fixture" }));
		expect(await Promise.race([code, Bun.sleep(2000).then(() => 0)])).toBe(1013);
	} finally {
		release();
		await blocked;
		await binding.close();
		await s.host.close();
	}
});
test("safe binding configuration refuses weak secret and accidental remote bind", async () => {
	const s = await fixture([]);
	try {
		expect(() => serveWebSocket(s.host, { secret: "weak" })).toThrow();
		expect(() => serveWebSocket(s.host, { secret: secret(), hostname: "0.0.0.0" })).toThrow();
	} finally {
		await s.host.close();
	}
});
test("a reused frame id closes the socket with 1008 and no reply", async () => {
	const s = await fixture([]),
		token = secret(),
		binding = serveWebSocket(s.host, { secret: token });
	try {
		const peer = await socketPeer(binding.url, token);
		const closing = new Promise<{ code: number; reason: string }>((resolve) =>
			peer.ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason }), { once: true }),
		);
		const attached = await peer.request({ type: "attach", id: "same", v: 0, session: "ses_fixture" });
		expect(attached.type).toBe("attached");
		const count = peer.frames.length;
		peer.ws.send(JSON.stringify({ type: "detach", id: "same", attachment: attached.attachment }));
		expect(await closing).toEqual({ code: 1008, reason: "Reused request id" });
		expect(peer.frames.length).toBe(count);
	} finally {
		await binding.close();
		await s.host.close();
	}
});
