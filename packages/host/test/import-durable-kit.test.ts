// importDurableKitStore: a synthetic Durable Kit store (real Pi Durable conversations + Kit catalog and ledger files)
// becomes a byoagnt store with the same Sessions, profiles, active Session and answerable old receipts.
import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	AgentStore,
	CONVERSION_RECEIPT,
	convertDurableKitStore,
	importDurableKitStore,
	loopbackChannel,
	OwnerConflict,
	openStorage,
	requireConverted,
	type StoreOptions,
} from "../src";
import { SessionClient } from "@byoagnt/client";

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function must<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("missing value");
	return value;
}
const until = async (ok: () => boolean | Promise<boolean>, label: string) => {
	const end = Date.now() + 5000;
	while (Date.now() < end) {
		if (await ok()) return;
		await Bun.sleep(5);
	}
	throw new Error(`timed out: ${label}`);
};

/** A Durable Kit store: root + two conversations with answered prompts, and Kit's JSON files beside the storage. */
async function kitStore() {
	const dir = mkdtempSync(join(tmpdir(), "byoagnt-kit-"));
	dirs.push(dir);
	const faux = fauxProvider({ api: "faux-kit", provider: "faux" });
	faux.setResponses(
		["one", "two", "three", "after import"].map((a) => fauxAssistantMessage(a, { timestamp: 1767225600000 })),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
	// Durable Kit kept its conversations in SQLite at <store>/session.sqlite
	const storage = () => openNodeSqliteStorage(join(dir, "session.sqlite"));
	let now = 1767225600000;
	const harness = await Harness.open(
		await storage(),
		{ models, registry: createRegistry(), now: () => ++now },
		ctx,
	);
	const root = await harness.root(ctx, { agent: { model, instructions: "You are Ada." } });
	const bob = await harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { model, instructions: "You are Bob." } } as never,
		ctx,
	);
	const quiet = await harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { model, instructions: "" } } as never,
		ctx,
	);
	harness.resume();
	const ask = async (conversation: typeof root, requestId: string, text: string) => {
		const sub = await conversation.submit({ type: "input", requestId, content: text } as never, ctx);
		await sub.wait(ctx);
		return sub.id as unknown as number;
	};
	const s1 = await ask(root, "req-a", "hallo");
	const s2 = await ask(bob, "req-b", "hi bob");
	const s3 = await ask(root, "req-c", "noch was");
	await harness.close(ctx);
	const receipt = (session: string, request_id: string) => ({
		type: "receipt",
		session,
		request_id,
		kind: "prompt",
		status: "done",
	});
	const bobSession = `ses_c${bob.id}`;
	writeFileSync(
		join(dir, "conversations.json"),
		JSON.stringify({
			active: bobSession,
			conversations: [
				{ session: "ses_ada", conversationId: root.id, created: "2026-11-01T00:00:00Z" },
				{ session: bobSession, conversationId: bob.id, created: "2026-11-02T00:00:00Z", profile: "bob" },
				{
					session: `ses_c${quiet.id}`,
					conversationId: quiet.id,
					created: "2026-11-03T00:00:00Z",
					profile: "gone",
				},
				{ session: "ses_c9999", conversationId: 9999, created: "2026-11-04T00:00:00Z" },
			],
		}),
	);
	writeFileSync(
		join(dir, "requests.json"),
		JSON.stringify({
			"req-a": { digest: "d-a", kind: "prompt", receipt: receipt("ses_ada", "req-a"), submissionId: s1 },
			"req-c": { digest: "d-c", kind: "prompt", receipt: receipt("ses_ada", "req-c"), submissionId: s3 },
		}),
	);
	writeFileSync(
		join(dir, `requests-${bobSession}.json`),
		JSON.stringify({
			"req-b": { digest: "d-b", kind: "prompt", receipt: receipt(bobSession, "req-b"), submissionId: s2 },
		}),
	);
	const options = (extra: Partial<StoreOptions> = {}): StoreOptions => ({
		session: "ses_ada",
		storage: { sqlite: join(dir, "session.sqlite") },
		lock: dir,
		models,
		profile: { persona: { name: "Ada", prompt: "You are Ada.", model } },
		profiles: { bob: { persona: { name: "Bob", prompt: "You are Bob.", model } } },
		now: () => ++now,
		settings: {
			progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
		},
		...extra,
	});
	return { dir, storage, options, bobSession, quietSession: `ses_c${quiet.id}` };
}

test("a Durable Kit store imports with its Sessions, profiles, active Session and old receipts; conversations go on", async () => {
	const k = await kitStore();
	const before = readFileSync(join(k.dir, "conversations.json"), "utf8");
	const result = await importDurableKitStore({ dir: k.dir, storage: k.storage, session: "ses_ada" });
	expect(result).toMatchObject({ sessions: 3, active: k.bobSession, ledgers: 2, records: 3 });
	expect(result.skipped).toEqual([{ session: "ses_c9999", reason: "conversation 9999 not in the storage" }]);
	expect(readFileSync(join(k.dir, "conversations.json"), "utf8")).toBe(before);
	const store = await AgentStore.open(k.options());
	try {
		expect(await store.active()).toBe(k.bobSession);
		expect((await store.sessions()).map((s) => [s.session, s.profile ?? null])).toEqual([
			["ses_ada", null],
			[k.bobSession, "bob"],
		]);
		expect(store.unavailable()).toEqual([
			{ session: k.quietSession, reason: "profile gone is not configured" },
		]);
		expect((await must(store.host("ses_ada")).receipt("req-a"))?.status).toBe("done");
		expect((await must(store.host("ses_ada")).receipt("req-c"))?.status).toBe("done");
		expect((await must(store.host(k.bobSession)).receipt("req-b"))?.status).toBe("done");
		expect(await must(store.host(k.bobSession)).receipt("req-a")).toBeUndefined();
		// read-only transcript pages: the active Session by default, any other by id, nothing activated
		const text = async (session?: string) =>
			JSON.stringify((await store.entries(session, { order: "ascending" }, 50)).items);
		expect(await text()).toContain("hi bob");
		expect(await text("ses_ada")).toContain("noch was");
		expect(await text("ses_ada")).not.toContain("hi bob");
		expect(await store.active()).toBe(k.bobSession);
		await expect(store.entries("ses_nope", { order: "ascending" }, 5)).rejects.toThrow(
			"Unknown Session ses_nope",
		);
		// the imported conversation continues through a client
		const client = new SessionClient(k.bobSession);
		const channel = loopbackChannel(store);
		client.connect(channel);
		await until(() => client.snapshot.attachment !== null, "attached");
		const id = client.submit("prompt", "still there?");
		await until(() => client.snapshot.receipts[id]?.status === "done", "answered");
		channel.close();
	} finally {
		await store.close();
	}
	await expect(importDurableKitStore({ dir: k.dir, storage: k.storage, session: "ses_ada" })).rejects.toThrow(
		"already has a byoagnt catalog",
	);
});

test("the import refuses while a Durable Kit host owns the store, and checks its inputs", async () => {
	const k = await kitStore();
	mkdirSync(join(k.dir, "owner.lock"));
	writeFileSync(join(k.dir, "owner.lock", "pid"), String(process.pid)); // a live owner, as a running Kit host
	await expect(
		importDurableKitStore({ dir: k.dir, storage: k.storage, session: "ses_ada" }),
	).rejects.toBeInstanceOf(OwnerConflict);
	rmSync(join(k.dir, "owner.lock"), { recursive: true });
	await expect(
		importDurableKitStore({ dir: k.dir, storage: k.storage, session: "ses_other" }),
	).rejects.toThrow("root Session ses_other");
	writeFileSync(join(k.dir, "requests.json"), JSON.stringify({ broken: { kind: "prompt" } }));
	await expect(importDurableKitStore({ dir: k.dir, storage: k.storage, session: "ses_ada" })).rejects.toThrow(
		"not a Durable Kit record",
	);
});

test("convertDurableKitStore backs up first, imports, leaves a receipt; refuses an owned store before any backup", async () => {
	const k = await kitStore();
	const before = readFileSync(join(k.dir, "conversations.json"), "utf8");
	expect(() => requireConverted(k.dir)).toThrow("was not converted");
	mkdirSync(join(k.dir, "owner.lock"));
	writeFileSync(join(k.dir, "owner.lock", "pid"), String(process.pid));
	const refusedBackup = join(k.dir, "..", `${k.dir.split("/").pop()}-refused`);
	await expect(
		convertDurableKitStore({ dir: k.dir, session: "ses_ada", backup: refusedBackup }),
	).rejects.toBeInstanceOf(OwnerConflict);
	expect(existsSync(refusedBackup)).toBe(false);
	rmSync(join(k.dir, "owner.lock"), { recursive: true });
	const backup = join(k.dir, "backup");
	const r = await convertDurableKitStore({ dir: k.dir, session: "ses_ada", backup });
	expect(r).toMatchObject({ sessions: 3, records: 3, backup, backedUp: 4 });
	expect(readdirSync(backup).sort()).toEqual(
		["conversations.json", "requests.json", `requests-${k.bobSession}.json`, "session.sqlite"].sort(),
	);
	expect(JSON.parse(readFileSync(join(k.dir, CONVERSION_RECEIPT), "utf8")).sessions).toBe(3);
	expect(readFileSync(join(k.dir, "conversations.json"), "utf8")).toBe(before);
	expect(() => requireConverted(k.dir)).not.toThrow();
	// the backup is the store as Durable Kit left it: it imports again on its own
	expect(
		(
			await importDurableKitStore({
				dir: backup,
				storage: () => openStorage({ sqlite: join(backup, "session.sqlite") }),
				session: "ses_ada",
			})
		).sessions,
	).toBe(3);
	await expect(
		convertDurableKitStore({ dir: k.dir, session: "ses_ada", backup: join(k.dir, "again") }),
	).rejects.toThrow("already has a byoagnt catalog");
});
