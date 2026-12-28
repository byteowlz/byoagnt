// OpenAI chat-completions endpoints as pi-ai providers, as Durable Kit bound them: one fixed route, no redirects,
// no retries, a bounded body, a request timeout, and the key read at runtime from an environment variable or a
// provider of ~/.pi/agent/models.json. Several endpoints share one Models registry, so profiles can pick per Session.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Model, Models, ProviderStreams, StreamOptions } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import type { ModelEntry } from "./store";

export interface OpenAICompatibleConfig {
	/** Provider id shown to clients and in logs, for example "local" or "gpu-server". */
	provider: string;
	modelId: string;
	/** Ends before `/chat/completions`, usually at `/v1`. */
	baseUrl: string;
	/** Where it runs, as the application labels it ("local", "private", "cloud"). */
	location?: string;
	label?: string;
	/** Key source: an environment variable, or a provider id of the pi models file. Absent: no key ("none"). */
	apiKey?: { env: string } | { piModelsProvider: string };
	contextWindow?: number;
	maxTokens?: number;
	timeoutMs?: number;
	reasoning?: boolean;
	/** Extra request body fields, for example `{ reasoning_effort: "low" }`. */
	extraBody?: Record<string, unknown>;
}
export interface ModelBindingOptions {
	/** The pi models file for `piModelsProvider` keys. Default `~/.pi/agent/models.json`. */
	piModelsFile?: string;
}

function resolveKey(
	cfg: OpenAICompatibleConfig,
	file: string,
): { key: string; headers: Record<string, string> } {
	if (!cfg.apiKey) return { key: "none", headers: {} };
	if ("env" in cfg.apiKey) {
		const key = process.env[cfg.apiKey.env];
		if (!key) throw new Error(`model key environment variable ${cfg.apiKey.env} is not set`);
		return { key, headers: {} };
	}
	const p = JSON.parse(readFileSync(file, "utf8")).providers?.[cfg.apiKey.piModelsProvider];
	if (!p) throw new Error(`provider ${cfg.apiKey.piModelsProvider} not found in ${file}`);
	let key: string = p.apiKey ?? "none";
	if (key.startsWith("$")) key = process.env[key.slice(1)] ?? "";
	else if (/^[A-Z_][A-Z0-9_]*$/.test(key) && process.env[key]) key = process.env[key] ?? key;
	return { key, headers: p.headers ?? {} };
}

function providerParts(cfg: OpenAICompatibleConfig, file: string) {
	const base = cfg.baseUrl.replace(/\/+$/, "");
	const completionUrl = `${base}/chat/completions`;
	const { key, headers } = resolveKey(cfg, file);
	const timeoutMs = cfg.timeoutMs ?? 120_000;
	const maxTokens = cfg.maxTokens ?? 4096;
	const model = {
		id: cfg.modelId,
		name: cfg.modelId,
		provider: cfg.provider,
		api: "openai-completions",
		baseUrl: base,
		reasoning: cfg.reasoning ?? false,
		input: ["text"],
		contextWindow: cfg.contextWindow ?? 131072,
		maxTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			supportsUsageInStreaming: true,
			supportsStrictMode: false,
			maxTokensField: "max_tokens",
			sendSessionAffinityHeaders: false,
		},
	} as Model<"openai-completions">;
	const guarded = Object.assign(
		async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const request = new Request(input, init);
			if (request.url !== completionUrl || request.method !== "POST") throw new Error("model route denied");
			let body = await request.text();
			if (cfg.extraBody) body = JSON.stringify({ ...JSON.parse(body), ...cfg.extraBody });
			const h = new Headers(request.headers);
			h.set("Authorization", `Bearer ${key}`);
			for (const [k, v] of Object.entries(headers)) h.set(k, v);
			const response = await fetch(completionUrl, {
				method: "POST",
				headers: h,
				body,
				signal: request.signal,
				redirect: "manual",
			});
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel();
				throw new Error("model redirects are denied");
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(`model HTTP ${response.status}`);
			}
			return response;
		},
		{
			preconnect() {
				throw new Error("preconnect disabled");
			},
		},
	) as typeof fetch;
	const options = (supplied?: StreamOptions) => ({
		...supplied,
		apiKey: key,
		fetch: guarded,
		maxRetries: 0,
		timeoutMs,
		signal: AbortSignal.any([...(supplied?.signal ? [supplied.signal] : []), AbortSignal.timeout(timeoutMs)]),
		maxTokens: Math.min(supplied?.maxTokens ?? maxTokens, maxTokens),
	});
	const upstream = openAICompletionsApi();
	const api: ProviderStreams = {
		stream: (_m, context, supplied) => upstream.stream(model, context, options(supplied)),
		streamSimple: (_m, context, supplied) => upstream.streamSimple(model, context, options(supplied)),
	};
	return { model, api, key };
}

/**
 * Several OpenAI-compatible endpoints in one Models registry, with the store catalog entries naming them. Entries
 * with the same provider id become one provider; each (provider, modelId) pair must be unique.
 */
export function openAICompatibleModels(
	cfgs: readonly OpenAICompatibleConfig[],
	options: ModelBindingOptions = {},
): { models: Models; entries: ModelEntry[] } {
	const file = options.piModelsFile ?? join(homedir(), ".pi/agent/models.json");
	const models = createModels();
	const byProvider = new Map<
		string,
		{ list: Model<"openai-completions">[]; apis: Map<string, ProviderStreams>; key: string }
	>();
	const entries: ModelEntry[] = [];
	for (const cfg of cfgs) {
		const { model, api, key } = providerParts(cfg, file);
		let e = byProvider.get(cfg.provider);
		if (!e) {
			e = { list: [], apis: new Map(), key };
			byProvider.set(cfg.provider, e);
		}
		if (e.apis.has(cfg.modelId)) throw new Error(`model ${cfg.provider}/${cfg.modelId} is configured twice`);
		e.list.push(model);
		e.apis.set(cfg.modelId, api);
		entries.push({
			ref: { provider: cfg.provider, modelId: cfg.modelId },
			label: cfg.label ?? `${cfg.provider}/${cfg.modelId}`,
			...(cfg.location ? { location: cfg.location } : {}),
		});
	}
	for (const [id, e] of byProvider) {
		const pick = (m: unknown) => {
			const api = e.apis.get((m as { id: string }).id);
			if (!api) throw new Error(`model ${(m as { id: string }).id} is not configured for ${id}`);
			return api;
		};
		const api: ProviderStreams = {
			stream: (m, context, supplied) => pick(m).stream(m, context, supplied),
			streamSimple: (m, context, supplied) => pick(m).streamSimple(m, context, supplied),
		};
		models.setProvider(
			createProvider({
				id,
				models: e.list,
				api,
				auth: { apiKey: { name: `${id} key`, resolve: async () => ({ auth: { apiKey: e.key } }) } },
			} as never),
		);
	}
	return { models, entries };
}

/** One OpenAI-compatible endpoint; see `openAICompatibleModels`. */
export function openAICompatibleModel(
	cfg: OpenAICompatibleConfig,
	options: ModelBindingOptions = {},
): { models: Models; entry: ModelEntry } {
	const { models, entries } = openAICompatibleModels([cfg], options);
	const entry = entries[0];
	if (!entry) throw new Error("no model entry");
	return { models, entry };
}
