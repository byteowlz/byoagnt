import { AgentHost, serveWebSocket, type ToolPack } from "@byoagnt/host";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

const here = new URL(".", import.meta.url);
export async function startExample(options: { storage: string; secret: string; port?: number }) {
	const faux = fauxProvider({ api: "faux-example", provider: "faux" });
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("echo", { text: "ping" }, { id: "example-echo" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("The tool returned ping."),
		fauxAssistantMessage([fauxToolCall("wait", {}, { id: "example-wait" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("Ready again."),
	]);
	const pack: ToolPack = {
		name: "example",
		permissions: ["example.echo", "example.wait"],
		tools: [
			defineTool({
				name: "echo",
				description: "Return text",
				parameters: obj({ text: str() }),
				replay: "safe",
				execute: async (args, api) => {
					await Bun.sleep(100);
					api.output(args.text);
					return {};
				},
			}),
			defineTool({
				name: "wait",
				description: "Wait until aborted",
				parameters: obj({}),
				execute: async (_args, _api, ctx) => {
					await new Promise<void>((_resolve, reject) => {
						const abort = () => reject(new Error("aborted"));
						if (ctx.abortSignal?.aborted) abort();
						else ctx.abortSignal?.addEventListener("abort", abort, { once: true });
					});
					return {};
				},
			}),
		],
	};
	const host = await AgentHost.open({
		session: "ses_example",
		storage: options.storage,
		models,
		persona: {
			name: "Example",
			prompt: "A deterministic local example.",
			model: { provider: model.provider, modelId: model.id },
		},
		tools: [pack],
		settings: {
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
			progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
		},
	});
	try {
		const built = await Bun.build({ entrypoints: [new URL("browser.ts", here).pathname], target: "browser" });
		if (!built.success) throw new Error("Browser example build failed");
		const script = built.outputs[0];
		if (!script) throw new Error("Browser build missing");
		const binding = serveWebSocket(host, {
			secret: options.secret,
			...(options.port === undefined ? {} : { port: options.port }),
			http: (request) => {
				const path = new URL(request.url).pathname;
				const headers = {
					"Content-Security-Policy":
						"default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
					"X-Content-Type-Options": "nosniff",
					"Cache-Control": "no-store",
				};
				if (path === "/")
					return new Response(Bun.file(new URL("index.html", here)), {
						headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
					});
				if (path === "/client.js")
					return new Response(script, {
						headers: { ...headers, "Content-Type": "text/javascript; charset=utf-8" },
					});
				return new Response("Not found", { status: 404, headers });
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
