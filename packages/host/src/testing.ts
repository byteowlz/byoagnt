// Test helpers for applications on byoagnt (ported from Durable Kit): upstream's faux model provider as a Models
// registry with its catalog entry, and in-memory storage, so an application's host tests need no model, network
// or Pi import paths of their own.
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ModelEntry } from "./store";

export { fauxAssistantMessage, fauxToolCall };
/** In-memory Pi Durable storage, for a store that lives only as long as the test. */
export { MemoryStorage } from "@earendil-works/pi-durable";
type FauxResponses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];

/** A faux model answering `responses` in order (messages, or functions of the request context returning one). */
export function fauxModels(options: { responses?: FauxResponses; tokensPerSecond?: number } = {}) {
	const faux = fauxProvider({
		api: "faux-app",
		provider: "faux",
		...(options.tokensPerSecond
			? { tokensPerSecond: options.tokensPerSecond, tokenSize: { min: 3, max: 3 } }
			: {}),
	});
	faux.setResponses(options.responses ?? []);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const entry: ModelEntry = {
		ref: { provider: model.provider, modelId: model.id },
		label: "faux (test)",
		location: "local",
	};
	return { faux, models, entry };
}
