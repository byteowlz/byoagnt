// Minimal chat example: one persona, one tool pack, a scripted demo model, and a styled page.
// The demo model is upstream's faux provider driven by a small rule set, so the example runs
// without credentials or network. Swap the model binding to bring a real agent.
import { AgentHost, serveWebSocket, type ToolPack } from "@byoagnt/host";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, str } from "@earendil-works/pi-schema";
import { textOf } from "./model";
import { barChartPng, dashboardPart, rolloutPart, uiPart } from "./parts";

export const SESSION = "ses_chat";
export const PERSONA = {
	name: "Demo agent",
	note: "Scripted demo model on your machine. Nothing leaves it.",
};
const here = new URL(".", import.meta.url);

type Message = { role: string; content?: unknown; toolName?: string };

/** One reply of the demo model, chosen from what arrived since its own last message. */
export function demoReply(messages: readonly Message[], call: number) {
	const since = messages.slice(messages.findLastIndex((m) => m.role === "assistant") + 1);
	const result = since.findLast((m) => m.role === "toolResult");
	const added = since
		.filter((m) => m.role === "user")
		.map((m) => textOf(m.content).trim())
		.filter(Boolean);
	if (result) {
		const output = textOf(result.content).trim();
		const said = output
			? `The ${result.toolName} tool returned: ${output}`
			: `The ${result.toolName} tool finished.`;
		const steer = added.length > 0 ? `. You added while it ran: "${added.join('", "')}".` : "";
		return fauxAssistantMessage(said + steer);
	}
	const text = added.at(-1) ?? "";
	const lower = text.toLowerCase();
	// Unique across host restarts: the transcript keeps every earlier call id.
	const id = `demo-${call}-${crypto.randomUUID().slice(0, 8)}`;
	const count = /count(?:\s+to)?\s+(\d{1,2})/.exec(lower);
	if (count) {
		const to = Math.min(Number(count[1]), 20);
		return fauxAssistantMessage([fauxToolCall("count", { to }, { id })], { stopReason: "toolUse" });
	}
	if (lower.startsWith("echo ")) {
		return fauxAssistantMessage([fauxToolCall("echo", { text: text.slice(5) }, { id })], {
			stopReason: "toolUse",
		});
	}
	if (/\b(form|rollout|choose)\b/.test(lower)) {
		return fauxAssistantMessage([fauxToolCall("show_part", { which: "rollout" }, { id })], {
			stopReason: "toolUse",
		});
	}
	if (lower.includes("dashboard")) {
		return fauxAssistantMessage([fauxToolCall("show_part", { which: "dashboard" }, { id })], {
			stopReason: "toolUse",
		});
	}
	if (lower.includes("chart")) {
		return fauxAssistantMessage([fauxToolCall("chart", {}, { id })], { stopReason: "toolUse" });
	}
	if (lower.includes("wait")) {
		return fauxAssistantMessage([fauxToolCall("wait", {}, { id })], { stopReason: "toolUse" });
	}
	return fauxAssistantMessage(
		`I am a scripted demo model, so I only follow a few rules. You said "${text}". ` +
			`Try "echo hello", "count to 5", "wait" (press Stop while I wait), "form", "dashboard" or "chart". ` +
			"While I count, send a steer and I will mention it. Open a second tab to watch the same conversation.",
	);
}

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("aborted"));
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(new Error("aborted"));
			},
			{ once: true },
		);
	});

/** Set once the host is open: tools show generative UI parts through it. */
let currentHost: AgentHost | undefined;

export const tools: ToolPack = {
	name: "demo",
	permissions: ["demo.echo", "demo.count", "demo.wait", "demo.show_part", "demo.chart"],
	tools: [
		defineTool({
			name: "show_part",
			description: "Show a generative UI part (an oqto.ui entry the host writes).",
			parameters: obj({ which: str() }),
			execute: async (args, api) => {
				const part = args.which === "dashboard" ? dashboardPart : rolloutPart;
				const partId = `part_${args.which}_${api.callId.replace(/[^A-Za-z0-9_-]/g, "").slice(-12)}`;
				if (!currentHost) throw new Error("Host not ready");
				await currentHost.append(
					{ kind: "oqto.ui", data: uiPart(partId, part, api.callId) },
					`${partId}-shown`,
				);
				api.output(`shown ${partId}`);
				return {};
			},
		}),
		defineTool({
			name: "chart",
			description: "Return a small bar chart as a PNG image.",
			parameters: obj({}),
			execute: async () => ({
				output: [
					{
						type: "image",
						data: Buffer.from(barChartPng([4, 9, 3, 6, 2, 7])).toString("base64"),
						mimeType: "image/png",
					},
				],
			}),
		}),
		defineTool({
			name: "echo",
			description: "Return the given text.",
			parameters: obj({ text: str() }),
			replay: "safe",
			execute: async (args, api) => {
				api.output(args.text);
				return {};
			},
		}),
		defineTool({
			name: "count",
			description: "Count from 1 to the given number, one step every 400 ms.",
			parameters: obj({ to: int() }),
			execute: async (args, api, ctx) => {
				for (let n = 1; n <= args.to; n++) {
					await sleep(400, ctx.abortSignal);
					api.output(n === 1 ? "1" : ` ${n}`);
				}
				return {};
			},
		}),
		defineTool({
			name: "wait",
			description: "Wait until the run is stopped.",
			parameters: obj({}),
			execute: async (_args, _api, ctx) => {
				await sleep(2 ** 31 - 1, ctx.abortSignal);
				return {};
			},
		}),
	],
};

const files: Record<string, [string, string]> = {
	"/": ["index.html", "text/html; charset=utf-8"],
	"/styles.css": ["styles.css", "text/css; charset=utf-8"],
	"/schemes.css": ["schemes.css", "text/css; charset=utf-8"],
	"/fonts/geo.ttf": ["assets/fonts/Geo-Regular.ttf", "font/ttf"],
	"/fonts/inter-400.woff2": ["assets/fonts/inter-400.woff2", "font/woff2"],
	"/fonts/inter-600.woff2": ["assets/fonts/inter-600.woff2", "font/woff2"],
	"/fonts/jetbrains-mono.ttf": ["assets/fonts/JetBrainsMono-Regular.ttf", "font/ttf"],
};

export async function startChat(options: {
	storage: string;
	secret: string;
	port?: number;
	tokensPerSecond?: number;
}) {
	const faux = fauxProvider({
		api: "demo",
		provider: "demo",
		models: [{ id: "scripted" }],
		tokensPerSecond: options.tokensPerSecond ?? 60,
		tokenSize: { min: 2, max: 4 },
	});
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	// Every step answers from the conversation it is given and queues the next step.
	const step = (context: { messages: readonly Message[] }, _o: unknown, state: { callCount: number }) => {
		faux.appendResponses([step]);
		return demoReply(context.messages, state.callCount);
	};
	faux.setResponses([step]);
	const host = await AgentHost.open({
		session: SESSION,
		storage: options.storage,
		models,
		persona: {
			name: PERSONA.name,
			prompt: "A scripted demo agent for the byoagnt chat example.",
			model: { provider: model.provider, modelId: model.id },
		},
		tools: [tools],
		settings: {
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
			progress: { partialIntervalMs: 50, outputIntervalMs: 50 },
		},
	});
	currentHost = host;
	try {
		const built = await Bun.build({ entrypoints: [new URL("app.ts", here).pathname], target: "browser" });
		const script = built.success ? built.outputs[0] : undefined;
		if (!script) throw new Error("Chat page build failed");
		const headers = {
			"Content-Security-Policy":
				"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; " +
				"base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Cache-Control": "no-store",
		};
		const binding = serveWebSocket(host, {
			secret: options.secret,
			...(options.port === undefined ? {} : { port: options.port }),
			http: (request) => {
				const path = new URL(request.url).pathname;
				if (path === "/app.js")
					return new Response(script, {
						headers: { ...headers, "Content-Type": "text/javascript; charset=utf-8" },
					});
				if (path === "/persona.json") return Response.json({ session: SESSION, ...PERSONA }, { headers });
				const file = Object.hasOwn(files, path) ? files[path] : undefined;
				if (!file) return new Response("Not found", { status: 404, headers });
				return new Response(Bun.file(new URL(file[0], here)), {
					headers: { ...headers, "Content-Type": file[1] },
				});
			},
		});
		return {
			host,
			binding,
			faux,
			async close() {
				await binding.close();
				await host.close();
			},
		};
	} catch (cause) {
		await host.close();
		throw cause;
	}
}
