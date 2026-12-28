// Plain tool packs (Durable Kit's format, no Pi API inside) run in a byoagnt host: validation, permissions as
// strings, prompt, setup, handler output, {ok:false} as an error result, and the call's abort signal.
import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { AgentHost, type PlainToolPack, permissionList, plainPackErrors, plainToolPack } from "../src";
import { until } from "./support";

const t = 1767225600000;
const call = (name: string, args: Record<string, string>, id: string) =>
	fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse", timestamp: t });

function pack(log: string[]): PlainToolPack {
	return {
		name: "weather",
		permissions: { network: { hosts: ["wttr.in"] }, env: ["WTTR_KEY"], exec: ["/usr/bin/curl"] },
		prompt: "Use weather_now for the current weather.",
		setup: async () => {
			log.push("setup");
		},
		tools: [
			{
				name: "weather_now",
				description: "Current weather",
				parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
				replay: "safe",
				handler: async (args: { city: string }) => ({ city: args.city, sky: "clear" }),
			},
			{
				name: "weather_fail",
				description: "Always fails",
				parameters: { type: "object", properties: {} },
				handler: async () => ({ ok: false, error: "no station" }),
			},
			{
				name: "weather_wait",
				description: "Waits until aborted",
				parameters: { type: "object", properties: {} },
				handler: (_args, { signal }) =>
					new Promise((resolve) => {
						signal.addEventListener("abort", () => {
							log.push("aborted");
							resolve("stopped");
						});
					}),
			},
		],
	};
}

test("a plain pack is validated and its permission need becomes byoagnt's list", () => {
	expect(plainPackErrors(pack([]))).toEqual([]);
	expect(plainPackErrors({ name: "Bad Name", tools: [], permissions: { exec: ["curl"] } })).toEqual([
		"name must match ^[a-z][a-z0-9_-]{0,63}$",
		"tools must be a non-empty array",
		"permission path is not absolute: curl",
	]);
	expect(() => plainToolPack({ ...pack([]), permissions: undefined as never })).toThrow("invalid tool pack");
	expect(permissionList(pack([]).permissions)).toEqual([
		"exec:/usr/bin/curl",
		"network:wttr.in",
		"env:WTTR_KEY",
	]);
	expect(permissionList({ network: "none", filesystem: { read: ["/a"], write: ["/b"] } })).toEqual([
		"network:none",
		"read:/a",
		"write:/b",
	]);
});

test("a plain pack runs in a host: prompt, setup, output, errors and abort", async () => {
	const log: string[] = [];
	const faux = fauxProvider({ api: "faux-plain", provider: "faux" });
	faux.setResponses([
		call("weather_now", { city: "Kiel" }, "c1"),
		call("weather_fail", {}, "c2"),
		fauxAssistantMessage("done", { timestamp: t }),
		call("weather_wait", {}, "c3"),
		fauxAssistantMessage("after abort", { timestamp: t }),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	let now = t;
	const host = await AgentHost.open({
		session: "ses_plain",
		storage: new MemoryStorage(),
		persona: { name: "P", prompt: "", model: { provider: model.provider, modelId: model.id } },
		models,
		tools: [plainToolPack(pack(log))],
		now: () => ++now,
		settings: {
			progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
		},
	});
	try {
		expect(log).toEqual(["setup"]);
		const frames: { type: string; [k: string]: unknown }[] = [];
		const c = host.connect(
			(f) => frames.push(f as never),
			() => {},
		);
		await c.request({ type: "attach", v: 0, session: "ses_plain", id: "a" }, 0);
		await c.request(
			{
				type: "submit",
				session: "ses_plain",
				id: "s",
				request_id: "r1",
				input: { kind: "prompt", text: "weather?" },
			},
			0,
		);
		await until(async () => (await host.receipt("r1"))?.status === "done", "first run");
		const agent = await host.conversation.agent(ctx);
		const section = agent.sections.find((x) => x.key === "weather");
		expect(section).toBeDefined();
		const transcript = async () =>
			JSON.stringify((await host.conversation.entries({ order: "ascending" }, 200, undefined, ctx)).items);
		const text = await transcript();
		expect(text).toContain(JSON.stringify(JSON.stringify({ city: "Kiel", sky: "clear" })).slice(1, -1));
		expect(text).toContain(JSON.stringify(JSON.stringify({ ok: false, error: "no station" })).slice(1, -1));
		expect(text.match(/"isError":true/g)?.length).toBe(1);
		await c.request(
			{
				type: "submit",
				session: "ses_plain",
				id: "s2",
				request_id: "r2",
				input: { kind: "prompt", text: "wait" },
			},
			0,
		);
		await until(async () => (await transcript()).includes("weather_wait"), "wait tool called");
		await Bun.sleep(30);
		await c.request({ type: "abort", session: "ses_plain", id: "s3", request_id: "r3" }, 0);
		await until(() => log.includes("aborted"), "handler saw the abort");
		c.close();
	} finally {
		await host.close();
	}
});
