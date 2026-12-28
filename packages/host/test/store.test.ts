// ADR 0002: one store, several Sessions, character profiles. Hermetic: faux model, temporary storage, no sockets.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Frame, validFrame } from "@byoagnt/client";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {
	AgentHost,
	AgentStore,
	type CloseReason,
	type Profile,
	type StoreOptions,
	type ToolPack,
} from "../src";
import { answer, until } from "./support";

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
	const d = mkdtempSync(join(tmpdir(), "byoagnt-store-"));
	dirs.push(d);
	return d;
};
const pack = (name: string): ToolPack => ({
	name,
	permissions: [],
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

function setup(responses: ReturnType<typeof answer>[] = []) {
	const faux = fauxProvider({ api: "faux-store", provider: "faux" });
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
	let now = 1767225600000;
	const persona = (name: string, prompt: string) => ({ name, prompt, model });
	const base = (storage: StoreOptions["storage"], extra: Partial<StoreOptions> = {}): StoreOptions => ({
		session: "ses_main",
		storage,
		models,
		profile: { persona: persona("Ada", "You are Ada."), addenda: ["Use expression tags."] },
		profiles: { bob: { persona: persona("Bob", "You are Bob."), addenda: ["Be brief."], tools: ["notes"] } },
		tools: [pack("notes"), pack("web")],
		now: () => ++now,
		settings: {
			progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
		},
		...extra,
	});
	return { faux, models, model, persona, base };
}
const submit = (session: string, requestId: string, text: string, id = `${session}-${requestId}`): Frame => ({
	type: "submit",
	id,
	session,
	request_id: requestId,
	input: { kind: "prompt", text },
});
/** The value, or a failed test: no non-null assertions. */
function must<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("missing value");
	return value;
}
const extNames = async (host: AgentHost) =>
	(await host.conversation.agent(ctx)).extensions.map((e) => e.name);

test("the root Session is the default character; created Sessions keep their profile's prompt, model and packs", async () => {
	const s = setup();
	const store = await AgentStore.open(s.base(new MemoryStorage()));
	try {
		const root = must(store.host("ses_main"));
		expect((await root.conversation.agent(ctx)).instructions).toBe("You are Ada.\n\nUse expression tags.");
		expect(await extNames(root)).toEqual(["notes", "web"]);
		const bob = await store.create("bob");
		expect(bob.session).toMatch(/^ses_c\d+$/);
		expect(bob.conversation.id).not.toBe(root.conversation.id);
		expect((await bob.conversation.agent(ctx)).instructions).toBe("You are Bob.\n\nBe brief.");
		expect(await extNames(bob)).toEqual(["notes"]);
		const plain = await store.create();
		expect((await plain.conversation.agent(ctx)).instructions).toBe("You are Ada.\n\nUse expression tags.");
		expect(
			(await store.sessions()).map((x) => [
				x.session === "ses_main" ? "root" : (x.profile ?? "default"),
				x.active,
			]),
		).toEqual([
			["root", true],
			["bob", false],
			["default", false],
		]);
		await expect(store.create("nobody")).rejects.toThrow("Unknown profile nobody");
	} finally {
		await store.close();
	}
});

test("each Session has its own ledger: the same request id is independent per Session, receipts name their Session", async () => {
	const s = setup([answer("root says hi"), answer("bob says hi")]);
	const store = await AgentStore.open(s.base(new MemoryStorage()));
	try {
		const bob = await store.create("bob");
		const frames: Frame[] = [];
		const c = store.connect((f) => frames.push(f));
		const a = await c.request(submit("ses_main", "r1", "hello"));
		const b = await c.request(submit(bob.session, "r1", "hello", "second"));
		expect([a.type, a.session, b.type, b.session]).toEqual(["receipt", "ses_main", "receipt", bob.session]);
		await until(
			async () =>
				(await must(store.host("ses_main")).receipt("r1"))?.status === "done" &&
				(await bob.receipt("r1"))?.status === "done",
		);
		expect(s.faux.state.callCount).toBe(2);
		for (const f of frames) expect(validFrame(f, "host")).toBe(true);
	} finally {
		await store.close();
	}
});

test("one connection spans Sessions: frame ids are unique across them, detach finds its Session, unknown Sessions are refused", async () => {
	const s = setup();
	const store = await AgentStore.open(s.base(new MemoryStorage()));
	try {
		const bob = await store.create("bob");
		const reasons: CloseReason[] = [];
		const c = store.connect(
			() => {},
			(r) => reasons.push(r),
		);
		const attach = (id: string, session: string): Frame => ({ type: "attach", id, session, v: 0 });
		const ra = await c.request(attach("a", "ses_main"));
		const rb = await c.request(attach("b", bob.session));
		expect([ra.type, rb.type]).toEqual(["attached", "attached"]);
		const unknown = await c.request(attach("u", "ses_nope"));
		expect([unknown.type, unknown.code]).toEqual(["error", "unknown_session"]);
		const detached = await c.request({ type: "detach", id: "d", attachment: rb.attachment });
		expect([detached.type, detached.attachment]).toEqual(["detached", rb.attachment]);
		await expect(c.request(attach("a", bob.session))).rejects.toThrow();
		expect(reasons).toEqual(["duplicate_id"]);
	} finally {
		await store.close();
	}
});

test("activate records the active Session and tells the previous one's clients through a kit.moved entry", async () => {
	const s = setup();
	const store = await AgentStore.open(s.base(new MemoryStorage()));
	try {
		const bob = await store.create("bob");
		await store.activate(bob.session);
		expect(await store.active()).toBe(bob.session);
		const page = await must(store.host("ses_main")).conversation.entries(
			{ order: "descending" } as never,
			5,
			undefined,
			ctx,
		);
		const moved = (page.items as unknown as Array<{ kind: string; data?: { to?: string } }>).find(
			(e) => e.kind === "kit.moved",
		);
		expect(moved?.data?.to).toBe(bob.session);
		await store.activate(bob.session); // already active: nothing written
		const again = await must(store.host("ses_main")).conversation.entries(
			{ order: "descending" } as never,
			5,
			undefined,
			ctx,
		);
		expect(
			(again.items as unknown as Array<{ kind: string }>).filter((e) => e.kind === "kit.moved"),
		).toHaveLength(1);
		await expect(store.activate("ses_nope")).rejects.toThrow("Unknown Session");
	} finally {
		await store.close();
	}
});

test("setProfile reconfigures that profile's live conversations; the model catalog constrains every profile", async () => {
	const s = setup();
	const catalog = [{ ref: s.model, label: "Fixture model", location: "local" }];
	const store = await AgentStore.open(s.base(new MemoryStorage(), { catalog }));
	try {
		const bob = await store.create("bob");
		const plain = await store.create();
		await store.setProfile("bob", { persona: s.persona("Bob", "You are Bob, now cheerful."), tools: false });
		expect((await bob.conversation.agent(ctx)).instructions).toBe("You are Bob, now cheerful.");
		expect(await extNames(bob)).toEqual([]);
		expect((await plain.conversation.agent(ctx)).instructions).toBe("You are Ada.\n\nUse expression tags.");
		const stranger: Profile = {
			persona: { name: "X", prompt: "x", model: { provider: "faux", modelId: "elsewhere" } },
		};
		await expect(store.setProfile("x", stranger)).rejects.toThrow("not in the model catalog");
		await expect(store.setProfile("y", { persona: s.persona("Y", "y"), tools: ["nope"] })).rejects.toThrow(
			"Unknown tool pack nope",
		);
		const info = await store.info();
		expect(info.models).toEqual(catalog);
		expect(info.profiles.map((p) => [p.id, p.name, p.tools])).toEqual([
			[null, "Ada", ["notes", "web"]],
			["bob", "Bob", []],
		]);
		expect(info.tools).toEqual(["notes.notes_echo", "web.web_echo"]);
	} finally {
		await store.close();
	}
	await expect(
		AgentStore.open(
			s.base(new MemoryStorage(), { catalog: [{ ref: { provider: "faux", modelId: "other" } }] }),
		),
	).rejects.toThrow("not in the model catalog");
});

test("a store reopens with its Sessions, profiles, ledgers and active Session; a single-Session store opens as its root", async () => {
	const s = setup([answer("first"), answer("second")]);
	const dir = tempDir();
	// written by the single-Session host
	const single = await AgentHost.open({
		session: "ses_main",
		storage: dir,
		models: s.models,
		persona: s.persona("Ada", "You are Ada."),
		now: () => Date.now(),
	});
	const c0 = single.connect(() => {});
	await c0.request(submit("ses_main", "early", "before the store"));
	await until(async () => (await single.receipt("early"))?.status === "done");
	await single.close();

	let store = await AgentStore.open(s.base(dir));
	const bobSession = (await store.create("bob")).session;
	await store.activate(bobSession);
	const c1 = store.connect(() => {});
	await c1.request(submit(bobSession, "late", "in bob"));
	await until(async () => (await must(store.host(bobSession)).receipt("late"))?.status === "done");
	await store.close();

	store = await AgentStore.open(s.base(dir));
	try {
		expect((await must(store.host("ses_main")).receipt("early"))?.status).toBe("done");
		expect((await must(store.host(bobSession)).receipt("late"))?.status).toBe("done");
		expect(await must(store.host(bobSession)).receipt("early")).toBeUndefined();
		expect(await store.active()).toBe(bobSession);
		expect((await store.sessions()).find((x) => x.session === bobSession)?.profile).toBe("bob");
		expect((await must(store.host(bobSession)).conversation.agent(ctx)).instructions).toBe(
			"You are Bob.\n\nBe brief.",
		);
		expect(must(store.host("ses_main")).store).toBe(must(store.host(bobSession)).store);
	} finally {
		await store.close();
	}
	await expect(AgentStore.open(s.base(dir, { session: "ses_other" }))).rejects.toThrow(
		"Storage belongs to another public Session",
	);
});

test("a pack may carry a ready-made extension: installed as is, selected by name, its name must match", async () => {
	const s = setup();
	const scripted = defineExtension({
		name: "scripted",
		tools: pack("scripted").tools,
		sections: [{ key: "scripted", render: () => "Scripts are available." }],
	});
	const store = await AgentStore.open(
		s.base(new MemoryStorage(), {
			tools: [pack("notes"), { name: "scripted", permissions: ["scripts"], tools: [], extension: scripted }],
			profiles: { bob: { persona: s.persona("Bob", "You are Bob."), tools: ["scripted"] } },
		}),
	);
	try {
		const bob = await store.create("bob");
		const agent = await bob.conversation.agent(ctx);
		expect(agent.extensions.map((e) => e.name)).toEqual(["scripted"]);
		expect(agent.extensions[0]).toBe(scripted);
		expect(agent.tools.map((t) => t.name)).toEqual(["scripted_echo"]);
	} finally {
		await store.close();
	}
	await expect(
		AgentStore.open(
			s.base(new MemoryStorage(), {
				tools: [{ name: "other", permissions: [], tools: [], extension: scripted }],
				profiles: {},
			}),
		),
	).rejects.toThrow("Tool pack other carries extension scripted");
});
