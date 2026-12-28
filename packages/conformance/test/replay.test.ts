import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bundle } from "../../../scripts/check-contract";
import { replayCached, replayClient, type Scenario } from "../src";

// Revision 2.1 two-connection scenario: turned on with the per-connection suite.
for (const name of readdirSync(join(bundle, "scenarios")))
	test(`client replays ${name}`, () => {
		const scenario = JSON.parse(readFileSync(join(bundle, "scenarios", name), "utf8")) as Scenario;
		expect(replayClient(scenario)).toBeGreaterThan(0);
	});
const two = () =>
	JSON.parse(readFileSync(join(bundle, "scenarios", "two-clients.json"), "utf8")) as Scenario & {
		steps: { conn?: string; close?: string; host?: Record<string, unknown> }[];
	};
test("two-clients: each connection's views are checked against its own client", () => {
	const scenario = two();
	expect(replayClient(scenario)).toBe(scenario.steps.filter((s) => s.value_sha256).length);
});
for (const [fault, message] of [
	["frame-after-close", "closed connection b"],
	["one-client", "view hash mismatch"],
	["final-receipt", "connection b holds req-b-1"],
] as const)
	test(`client replay rejects two-clients ${fault}`, async () => {
		const scenario = two();
		if (fault === "frame-after-close")
			scenario.steps.push({ conn: "b", host: { type: "detached", id: "x", attachment: "att_2" } });
		if (fault === "one-client") for (const step of scenario.steps) delete step.conn;
		if (fault === "final-receipt")
			(scenario.expect.receipts_by_conn as Record<string, Record<string, string[]>>).b = {
				"req-b-1": ["queued"],
			};
		expect(() => replayClient(scenario)).toThrow(message);
		if (fault !== "one-client") await expect(replayCached(scenario)).rejects.toThrow(message);
	});
