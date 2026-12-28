// What Durable Kit did better, now in byoagnt: one owner per store, tool-pack prompts,
// conversation previews, the HTTP agent API, an in-process channel, chat messages. Hermetic: faux model, temp dirs.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeTools, messages, working } from "@byoagnt/client";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { AgentHost, AgentStore, agentApi, OwnerConflict, type StoreOptions, type ToolPack } from "../src";

const ctx = BACKGROUND_CONTEXT;
/** The value, or a failed test: no non-null assertions. */
function must<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("missing value");
	return value;
}
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
	const d = mkdtempSync(join(tmpdir(), "byoagnt-ported-"));
	dirs.push(d);
	return d;
};
const echoPack = (name: string, prompt?: string): ToolPack => ({
	name,
	permissions: [],
	...(prompt ? { prompt } : {}),
	tools: [
		defineTool({
			name: `${name}_echo`,
			description: "Echo",
			parameters: obj({ text: str() }),
			replay: "safe",
			execute: async (args, api) => {
				api.output(String(args.text));
				return {};
			},
		}),
	],
});
function setup(answers: string[] = []) {
	const faux = fauxProvider({ api: "faux-ported", provider: "faux" });
	faux.setResponses(answers.map((a) => fauxAssistantMessage(a, { timestamp: 1767225600000 })));
	const models = createModels();
	models.setProvider(faux.provider);
	const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
	let now = 1767225600000;
	const options = (storage: StoreOptions["storage"], extra: Partial<StoreOptions> = {}): StoreOptions => ({
		session: "ses_main",
		storage,
		models,
		profile: { persona: { name: "Ada", prompt: "You are Ada.", model } },
		profiles: { bob: { persona: { name: "Bob", prompt: "You are Bob.", model }, tools: [] } },
		tools: [echoPack("memory", "Use memory_echo to remember things.")],
		now: () => ++now,
		settings: {
			progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
		},
		...extra,
	});
	return { models, model, options };
}

test("one owner per store: a second open is refused, a dead owner's lock is taken over, close releases it", async () => {
	const s = setup();
	const dir = tempDir();
	const first = await AgentStore.open(s.options(dir));
	await expect(AgentStore.open(s.options(dir))).rejects.toBeInstanceOf(OwnerConflict);
	await expect(
		AgentHost.open({
			session: "ses_main",
			storage: dir,
			models: s.models,
			persona: { name: "x", prompt: "", model: s.model },
		}),
	).rejects.toBeInstanceOf(OwnerConflict);
	await first.close();
	expect(existsSync(join(dir, "owner.lock"))).toBe(false);
	// a lock left by a process that no longer exists is taken over
	mkdirSync(join(dir, "owner.lock"));
	writeFileSync(join(dir, "owner.lock", "pid"), "2147483646");
	const second = await AgentStore.open(s.options(dir));
	await second.close();
	// a storage object with an explicit lock directory is guarded the same way
	const lockDir = tempDir();
	const a = await AgentStore.open(s.options(new MemoryStorage(), { lock: lockDir }));
	await expect(AgentStore.open(s.options(new MemoryStorage(), { lock: lockDir }))).rejects.toBeInstanceOf(
		OwnerConflict,
	);
	await a.close();
	// a failed open never leaves its lock behind
	await expect(
		AgentStore.open(
			s.options(dir, {
				tools: [echoPack("memory")],
				profiles: { bob: { persona: { name: "B", prompt: "", model: s.model }, tools: ["nope"] } },
			}),
		),
	).rejects.toThrow("Unknown tool pack nope");
	expect(existsSync(join(dir, "owner.lock"))).toBe(false);
});

test("a pack's prompt reaches only the characters that have the pack", async () => {
	const s = setup();
	const store = await AgentStore.open(s.options(new MemoryStorage()));
	try {
		const sections = async (session: string) => {
			const agent = await must(store.host(session)).conversation.agent(ctx);
			return agent.sections.map((x) => x.key);
		};
		expect(await sections("ses_main")).toContain("memory");
		const bob = await store.create("bob");
		expect(await sections(bob.session)).not.toContain("memory");
		await expect(
			AgentStore.open(
				s.options(new MemoryStorage(), {
					tools: [{ ...echoPack("x"), prompt: "p", extension: { name: "x" } }],
				}),
			),
		).rejects.toThrow("has both an extension and a prompt");
	} finally {
		await store.close();
	}
});

test("the agent API does what a page does: send and wait for the answer, list, create and activate conversations, write", async () => {
	const s = setup(["Hallo von Ada.", "Hi, Bob here."]);
	const store = await AgentStore.open(s.options(new MemoryStorage()));
	const token = "synthetic-agent-token-0123";
	const api = await agentApi(store, { token });
	const call = (path: string, init: { method?: string; body?: unknown; auth?: string } = {}) =>
		api.fetch(
			new Request(`http://local/api/agent${path}`, {
				method: init.method ?? "GET",
				headers: { authorization: `Bearer ${init.auth ?? token}`, "content-type": "application/json" },
				...(init.body ? { body: JSON.stringify(init.body) } : {}),
			}),
		);
	try {
		expect((await call("/state", { auth: "wrong-token-value-00000" }))?.status).toBe(401);
		expect(await api.fetch(new Request("http://local/other"))).toBeUndefined();
		const sent = await must(
			await call("/send", {
				method: "POST",
				body: { text: "Hallo!", wait: true },
			}),
		).json();
		expect([sent.status, sent.answer_text]).toEqual(["done", "Hallo von Ada."]);
		const state = await must(await call("/state")).json();
		expect(state.messages.map((m: { role: string; text: string }) => `${m.role}:${m.text}`)).toEqual([
			"user:Hallo!",
			"assistant:Hallo von Ada.",
		]);
		const list = await must(await call("/conversations")).json();
		expect(list.conversations[0]).toMatchObject({
			session: "ses_main",
			active: true,
			firstUserLine: "Hallo!",
		});
		const created = await must(
			await call("/conversations", {
				method: "POST",
				body: { profile: "bob" },
			}),
		).json();
		expect(api.session).toBe(created.session);
		const toBob = await must(
			await call("/send", { method: "POST", body: { text: "Hi", wait: true } }),
		).json();
		expect(toBob.answer_text).toBe("Hi, Bob here.");
		const back = await must(
			await call("/conversations/activate", {
				method: "POST",
				body: { session: "ses_main" },
			}),
		).json();
		expect(back.session).toBe("ses_main");
		const wrote = await must(
			await call("/write", {
				method: "POST",
				body: { kind: "app.note", data: { x: 1 } },
			}),
		).json();
		expect(wrote.type).toBe("receipt");
		expect((await call("/send", { method: "POST", body: {} }))?.status).toBe(400);
		expect((await call("/nope"))?.status).toBe(404);
		await expect(agentApi(store, { token: "short" })).rejects.toThrow("at least 16");
	} finally {
		api.close();
		await store.close();
	}
});

test("messages() renders user and assistant text in order", () => {
	const entries = [
		{ id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "Hallo" }] },
		{ id: 2, conversationId: 1, kind: "app.note" },
		{
			id: 3,
			conversationId: 1,
			kind: "pi.assistant",
			model: [{ role: "assistant", content: [{ type: "text", text: "Hi" }, { type: "toolCall" }] }],
		},
	];
	const view = {
		conversation: { id: 1 },
		entries,
		docs: { "pi.live": { generation: { message: { content: "streaming" } } } },
	};
	expect(messages({ entries, view } as never)).toEqual([
		{ entry: 1, role: "user", text: "Hallo", final: true },
		{ entry: 3, role: "assistant", text: "Hi", final: true },
		{ entry: -1, role: "assistant", text: "streaming", final: false },
	]);
});

test("before a view: no partial, not working, no tools; activeTools lists the run's tool calls", () => {
	const entries = [
		{ id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "Hallo" }] },
	];
	expect(messages({ entries } as never)).toEqual([{ entry: 1, role: "user", text: "Hallo", final: true }]);
	expect(working({})).toBe(false);
	expect(activeTools({ view: null })).toEqual([]);
	const view = {
		conversation: { id: 1 },
		entries: [],
		docs: { "pi.live": { run: {}, tools: [{ callId: "c1", name: "web_search", status: "running" }] } },
	};
	expect(working({ view } as never)).toBe(true);
	expect(activeTools({ view } as never)).toEqual([{ callId: "c1", name: "web_search", status: "running" }]);
});
