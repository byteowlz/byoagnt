// OpenAI-compatible model bindings against a local fake chat-completions server: the key from the pi models file or
// the environment, extra body fields, the max_tokens cap, one provider for two models, redirects denied.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { AgentStore, openAICompatibleModel, openAICompatibleModels } from "../src";
import { until } from "./support";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const f of cleanup.splice(0).reverse()) await f();
});
type Seen = { path: string; auth: string | null; body: Record<string, unknown> };
function fakeServer() {
	const seen: Seen[] = [];
	const chunk = (model: string, delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname.startsWith("/moved")) return Response.redirect("http://127.0.0.1:1/elsewhere", 302);
			const body = (await req.json()) as Record<string, unknown>;
			seen.push({ path: url.pathname, auth: req.headers.get("authorization"), body });
			const model = String(body.model);
			return new Response(
				`${chunk(model, { role: "assistant", content: `answer from ${model}` }, null)}${chunk(model, {}, "stop")}data: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	cleanup.push(() => server.stop(true));
	return { base: `http://127.0.0.1:${server.port}`, seen };
}
async function ask(
	models: ReturnType<typeof openAICompatibleModels>["models"],
	ref: { provider: string; modelId: string },
) {
	let now = 1767225600000;
	const store = await AgentStore.open({
		session: "ses_m",
		storage: new MemoryStorage(),
		models,
		profile: { persona: { name: "M", prompt: "", model: ref } },
		now: () => ++now,
		settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 } },
	});
	cleanup.push(() => store.close());
	const host = store.host("ses_m");
	if (!host) throw new Error("no host");
	const c = store.connect(
		() => {},
		() => {},
	);
	await c.request({ type: "attach", v: 0, session: "ses_m", id: "a" }, 0);
	await c.request(
		{ type: "submit", session: "ses_m", id: "s", request_id: "r1", input: { kind: "prompt", text: "hi" } },
		0,
	);
	const settled = new Set(["done", "unanswered"]);
	await until(async () => settled.has(String((await host.receipt("r1"))?.status)), "answered");
	const receipt = await host.receipt("r1");
	if (receipt?.status === "unanswered") return JSON.stringify(receipt);
	return JSON.stringify((await host.conversation.entries({ order: "ascending" }, 50, undefined, ctx)).items);
}

test("two models of one provider, the key from the pi models file, extra body and the max_tokens cap", async () => {
	const fake = fakeServer();
	const dir = mkdtempSync(join(tmpdir(), "byoagnt-models-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "models.json");
	writeFileSync(
		file,
		JSON.stringify({ providers: { hulk: { apiKey: "file-key", headers: { "x-route": "a" } } } }),
	);
	const { models, entries } = openAICompatibleModels(
		[
			{
				provider: "hulk",
				modelId: "big",
				baseUrl: `${fake.base}/v1/`,
				location: "private",
				apiKey: { piModelsProvider: "hulk" },
				maxTokens: 64,
				extraBody: { reasoning_effort: "low" },
			},
			{
				provider: "hulk",
				modelId: "small",
				baseUrl: `${fake.base}/v1`,
				label: "Small",
				apiKey: { piModelsProvider: "hulk" },
			},
		],
		{ piModelsFile: file },
	);
	expect(entries).toEqual([
		{ ref: { provider: "hulk", modelId: "big" }, label: "hulk/big", location: "private" },
		{ ref: { provider: "hulk", modelId: "small" }, label: "Small" },
	]);
	expect(await ask(models, { provider: "hulk", modelId: "big" })).toContain("answer from big");
	expect(fake.seen[0]).toMatchObject({
		path: "/v1/chat/completions",
		auth: "Bearer file-key",
		body: { model: "big", reasoning_effort: "low", max_tokens: 64 },
	});
	expect(await ask(models, { provider: "hulk", modelId: "small" })).toContain("answer from small");
	expect(fake.seen[1]?.body.reasoning_effort).toBeUndefined();
	expect(() =>
		openAICompatibleModels(
			[{ provider: "x", modelId: "a", baseUrl: fake.base, apiKey: { piModelsProvider: "nope" } }],
			{ piModelsFile: file },
		),
	).toThrow("provider nope not found");
	expect(() =>
		openAICompatibleModels([
			{ provider: "x", modelId: "a", baseUrl: fake.base },
			{ provider: "x", modelId: "a", baseUrl: fake.base },
		]),
	).toThrow("configured twice");
});

test("an environment key, and redirects are denied", async () => {
	const fake = fakeServer();
	process.env.BYOAGNT_TEST_KEY = "env-key";
	cleanup.push(() => delete process.env.BYOAGNT_TEST_KEY);
	const ok = openAICompatibleModel({
		provider: "e",
		modelId: "m",
		baseUrl: `${fake.base}/v1`,
		apiKey: { env: "BYOAGNT_TEST_KEY" },
	});
	expect(await ask(ok.models, ok.entry.ref)).toContain("answer from m");
	expect(fake.seen[0]?.auth).toBe("Bearer env-key");
	expect(() =>
		openAICompatibleModel({
			provider: "e",
			modelId: "m",
			baseUrl: fake.base,
			apiKey: { env: "BYOAGNT_UNSET_KEY" },
		}),
	).toThrow("BYOAGNT_UNSET_KEY is not set");
	const moved = openAICompatibleModel({ provider: "r", modelId: "m", baseUrl: `${fake.base}/moved/v1` });
	const text = await ask(moved.models, moved.entry.ref);
	expect(text).toContain("model redirects are denied");
	expect(fake.seen.length).toBe(1);
});
