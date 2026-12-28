import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bundle } from "../../../scripts/check-contract";
import { canonical, replayCached, type Scenario } from "../src";

const load = (name: string) => JSON.parse(readFileSync(join(bundle, "scenarios", name), "utf8")) as Scenario;
// Revision 2.1 two-connection scenario: turned on with the per-connection suite.
for (const name of readdirSync(join(bundle, "scenarios")))
	test(`caching client replays ${name} and ends holding the full transcript`, async () => {
		const scenario = load(name);
		const result = await replayCached(scenario);
		expect(result.hashes).toBe(scenario.steps.filter((s) => s.value_sha256).length);
		expect(canonical(result.entries)).toBe(canonical(scenario.full_transcript ?? []));
		expect(result.gaps).toBe(0);
		expect(result.earlier).toBe(false);
	});
test("fill-gap: the second client starts from the first one's cache and fills the gap in two pages", async () => {
	const result = await replayCached(load("fill-gap.json"));
	expect(result.restarts).toBe(1);
	expect(result.reads).toBe(2);
});
test("load-earlier: three descending pages until next is absent", async () => {
	const result = await replayCached(load("load-earlier.json"));
	expect(result.restarts).toBe(0);
	expect(result.reads).toBe(3);
});
test("two-clients: one caching client per connection; b is closed silently, both hold the transcript", async () => {
	const scenario = load("two-clients.json");
	const result = await replayCached(scenario);
	expect(Object.keys(result.connections).sort()).toEqual(["a", "b"]);
	expect(result.connections.a?.closed).toBe(false);
	expect(result.connections.b?.closed).toBe(true);
	for (const conn of ["a", "b"])
		expect(canonical(result.connections[conn]?.entries)).toBe(canonical(scenario.full_transcript ?? []));
	expect(result.restarts).toBe(0);
});
