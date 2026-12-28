import { expect, test } from "bun:test";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { AgentStore } from "../src";
import { fauxAssistantMessage, fauxModels } from "../src/testing";
import { until } from "./support";

test("fauxModels drives a store without a model, and sees each request", async () => {
	const seen: string[] = [];
	const { models, entry } = fauxModels({
		responses: [
			(context) => {
				seen.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("hallo");
			},
		],
	});
	expect(entry).toMatchObject({ label: "faux (test)", location: "local" });
	const store = await AgentStore.open({
		session: "ses_t",
		storage: new MemoryStorage(),
		models,
		catalog: [entry],
		profile: { persona: { name: "T", prompt: "", model: entry.ref } },
	});
	try {
		const c = store.connect(() => {});
		await c.request(
			{ type: "submit", session: "ses_t", id: "s", request_id: "r", input: { kind: "prompt", text: "hi" } },
			0,
		);
		const host = store.host("ses_t");
		await until(async () => (await host?.receipt("r"))?.status === "done", "answered");
		expect(seen[0]).toContain("hi");
	} finally {
		await store.close();
	}
});
