import { expect } from "bun:test";
import { applyOps, type Frame, type View, validFrame } from "@byoagnt/client";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { AgentHost, type CloseReason, type HostOptions, type ToolPack } from "../src";
export const answer = (text: string) => fauxAssistantMessage(text, { timestamp: 1767225600000 });
export const callTool = (name: string, args: Record<string, string>, id: string) =>
	fauxAssistantMessage([fauxToolCall(name, args, { id })], {
		stopReason: "toolUse",
		timestamp: 1767225600000,
	});
/** Revision 2.2: the part the `show_part` fixture tool shows, as in the captured `ui-part` scenario. */
export const uiPart = (partId: string, state: string, call: string) => ({
	part: {
		schema: "oqto.openui.part.v1",
		partId,
		profile: { id: "oqto", version: "0.2.2" },
		body: 'root = Stack([TextContent("Pick a sandbox profile")])',
		fallback: "== Pick a sandbox profile ==",
		answer: { schema: { type: "object" }, timeoutSeconds: 600 },
	},
	state,
	origin: { call },
});
export async function fixture(
	responses: ReturnType<typeof answer>[],
	storage: HostOptions["storage"] = new MemoryStorage(),
	stream = false,
	parts = false,
) {
	const faux = fauxProvider({
		api: "faux-fixture",
		provider: "faux",
		...(stream ? { tokensPerSecond: 100, tokenSize: { min: 3, max: 3 } } : {}),
	});
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
	const gate = (name: string) => {
		let g = gates.get(name);
		if (!g) {
			let release = () => {};
			const promise = new Promise<void>((resolve) => {
				release = resolve;
			});
			g = { promise, release };
			gates.set(name, g);
		}
		return g;
	};
	let host: AgentHost | undefined;
	const showPart = defineTool({
		name: "show_part",
		description: "Show a generative UI part to the user.",
		parameters: obj({ partId: str() }),
		execute: async (args, api) => {
			await host?.append(
				{ kind: "oqto.ui", data: uiPart(args.partId, "shown", api.callId) },
				`part-${args.partId}-shown`,
			);
			api.output(`shown:${args.partId}`);
			return {};
		},
	});
	const pack: ToolPack = {
		name: "fixture",
		permissions: ["test.echo"],
		tools: [
			...(parts ? [showPart] : []),
			defineTool({
				name: "echo",
				description: "Echo text",
				parameters: obj({ text: str() }),
				replay: "safe",
				execute: async (args, api) => {
					api.output(`echo:${args.text}`);
					return {};
				},
			}),
			defineTool({
				name: "gate",
				description: "Wait for release",
				parameters: obj({ name: str() }),
				execute: async (args, _api, ctx) => {
					await new Promise<void>((resolve, reject) => {
						const stop = () => reject(new Error("aborted"));
						if (ctx.abortSignal?.aborted) return stop();
						ctx.abortSignal?.addEventListener("abort", stop, { once: true });
						void gate(args.name).promise.then(() => {
							ctx.abortSignal?.removeEventListener("abort", stop);
							resolve();
						});
					});
					return { output: [{ type: "text", text: `released:${args.name}` }] };
				},
			}),
		],
	};
	let now = 1767225600000;
	const model = faux.getModel();
	const options: HostOptions = {
		session: "ses_fixture",
		storage,
		persona: { name: "Fixture", prompt: "", model: { provider: model.provider, modelId: model.id } },
		models,
		tools: [pack],
		now: () => ++now,
		settings: {
			progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
		},
	};
	host = await AgentHost.open(options);
	return { host, options, faux, gate };
}
export async function until(predicate: () => boolean | Promise<boolean>, label = "condition"): Promise<void> {
	const deadline = Date.now() + 10000;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await Bun.sleep(2);
	}
	throw new Error(`Timed out: ${label}`);
}

/** A host connection that records its frames, closes and trace, and applies its views. */
export function peer(host: AgentHost) {
	const frames: Frame[] = [];
	const trace: { client?: Frame; host?: Frame }[] = [];
	const reasons: CloseReason[] = [];
	let closed = 0,
		value: unknown;
	const connection = host.connect(
		(f) => {
			expect(validFrame(f, "host")).toBe(true);
			frames.push(f);
			trace.push({ host: f });
			if (f.type === "view") value = applyOps(value, f.ops);
		},
		(reason) => {
			closed++;
			reasons.push(reason);
		},
	);
	return {
		connection,
		frames,
		trace,
		reasons,
		get closed() {
			return closed;
		},
		get view() {
			return value as View;
		},
		request(frame: Frame) {
			trace.push({ client: frame });
			return connection.request(frame);
		},
	};
}
export const note = (requestId: string, data: unknown, id = requestId): Frame => ({
	type: "write",
	id,
	session: "ses_fixture",
	request_id: requestId,
	entry: { kind: "app.note", data },
});
