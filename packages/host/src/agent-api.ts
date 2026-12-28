// HTTP agent API over an AgentStore (ported from Durable Kit): an agent or CLI can do what a page does, without a
// browser. Bearer token, compared in constant time. One in-process client follows the store's active Session.
//
//   GET  {base}/state                              -> { session, working, messages, receipts, info }
//   POST {base}/send { text, kind?, wait?, request_id? }  -> first receipt; with wait: settled receipt + answer_text
//   POST {base}/stop                               -> abort receipt
//   POST {base}/write { kind, data? }              -> passive entry receipt (never wakes the model)
//   GET  {base}/conversations                      -> { conversations: [...sessions with first user line] }
//   POST {base}/conversations { profile? }         -> new conversation for a character, activated (stops a running answer)
//   POST {base}/conversations/activate { session } -> continue an earlier conversation
import { timingSafeEqual } from "node:crypto";
import { messages, type Receipt, SessionClient, working } from "../../client/src/index";
import { loopbackChannel } from "./loopback";
import type { AgentStore } from "./store";

const tokenOk = (req: Request, token: string) => {
	const h = req.headers.get("authorization") ?? "";
	const given = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
	const want = Buffer.from(token);
	return given.length === want.length && timingSafeEqual(given, want);
};
const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface AgentApi {
	/** Answers the agent routes; undefined for any other path. */
	fetch(req: Request): Promise<Response | undefined>;
	/** The Session the API currently works on (the store's active one). */
	readonly session: string;
	close(): void;
}

export async function agentApi(store: AgentStore, o: { token: string; base?: string }): Promise<AgentApi> {
	if (o.token.length < 16) throw new Error("agent API token must have at least 16 characters");
	const base = o.base ?? "/api/agent";
	let client: SessionClient;
	let channel: ReturnType<typeof loopbackChannel>;
	const bind = async (session: string) => {
		channel?.close();
		client = new SessionClient(session, { window: { min: 50 } });
		channel = loopbackChannel(store);
		client.connect(channel);
		for (let i = 0; i < 200 && client.snapshot.attachment === null; i++) await sleep(5);
	};
	await bind(await store.active());
	const follow = async () => {
		const active = await store.active();
		if (active !== client.session) await bind(active);
	};
	/** First receipt, or (wait) the settled one. */
	const receipt = async (requestId: string, wait: boolean): Promise<Receipt> => {
		for (;;) {
			const r = client.snapshot.receipts[requestId];
			if (r && (!wait || r.status === "done" || r.status === "unanswered")) return r;
			await sleep(10);
		}
	};
	return {
		get session() {
			return client.session;
		},
		close() {
			channel?.close();
		},
		async fetch(req: Request): Promise<Response | undefined> {
			const path = new URL(req.url).pathname;
			if (!path.startsWith(`${base}/`)) return undefined;
			if (!tokenOk(req, o.token)) return json(401, { error: "unauthorized" });
			await follow();
			const body = async <T>() =>
				req.method === "POST" ? ((await req.json().catch(() => ({}))) as T) : ({} as T);
			if (path === `${base}/state` && req.method === "GET") {
				const s = client.snapshot;
				return json(200, {
					session: client.session,
					working: working(s),
					messages: messages(s),
					receipts: s.receipts,
					info: await store.info(),
				});
			}
			if (path === `${base}/send` && req.method === "POST") {
				const b = await body<{ text?: string; kind?: string; wait?: boolean; request_id?: string }>();
				if (!b.text?.trim()) return json(400, { error: "text required" });
				const kind =
					b.kind === "steer" || b.kind === "follow_up" || b.kind === "prompt"
						? b.kind
						: working(client.snapshot)
							? "follow_up"
							: "prompt";
				try {
					const id = client.submit(kind, b.text, ...(b.request_id ? [b.request_id] : []));
					const r = await receipt(id, Boolean(b.wait));
					if (!b.wait) return json(200, r);
					const answer =
						r.answer !== undefined
							? messages(client.snapshot)
									.filter((m) => m.entry === r.answer)
									.map((m) => m.text)
									.join("")
							: undefined;
					return json(200, { ...r, ...(answer !== undefined ? { answer_text: answer } : {}) });
				} catch (e) {
					return json(409, { error: String((e as Error).message ?? e) });
				}
			}
			if (path === `${base}/stop` && req.method === "POST")
				return json(200, await receipt(client.abort(), false));
			if (path === `${base}/write` && req.method === "POST") {
				const b = await body<{ kind?: string; data?: unknown }>();
				if (!b.kind) return json(400, { error: "kind required" });
				try {
					return json(200, await receipt(client.write(b.kind, b.data), false));
				} catch (e) {
					return json(409, { error: String((e as Error).message ?? e) });
				}
			}
			if (path === `${base}/conversations` && req.method === "GET")
				return json(200, { conversations: await store.sessions({ preview: true }) });
			if (path === `${base}/conversations` && req.method === "POST") {
				const b = await body<{ profile?: string }>();
				if (working(client.snapshot)) await receipt(client.abort(), false).catch(() => undefined);
				try {
					const host = await store.create(b.profile || undefined);
					await store.activate(host.session);
					await follow();
					return json(200, { session: host.session, conversations: await store.sessions({ preview: true }) });
				} catch (e) {
					return json(404, { error: String((e as Error).message ?? e) });
				}
			}
			if (path === `${base}/conversations/activate` && req.method === "POST") {
				const b = await body<{ session?: string }>();
				try {
					await store.activate(String(b.session));
					await follow();
					return json(200, { session: client.session });
				} catch (e) {
					return json(404, { error: String((e as Error).message ?? e) });
				}
			}
			return json(404, { error: "unknown agent route" });
		},
	};
}
