import { expect, test } from "bun:test";
import fixtures from "../../../contract/session-view/v0/fixtures.json";
import vectors from "../../../contract/session-view/v0/ops-vectors.json";
import { applyOps, OpRefusal, validFrame } from "../src";

for (const vector of vectors.vectors)
	test(vector.name, () => {
		const before = structuredClone(vector.value);
		if ("error" in vector) {
			try {
				applyOps(vector.value, vector.ops);
				throw new Error("Applied refused vector");
			} catch (cause) {
				expect(cause).toBeInstanceOf(OpRefusal);
				expect((cause as OpRefusal).code as string).toBe(vector.error);
			}
		} else expect(applyOps(vector.value, vector.ops)).toEqual(vector.result);
		expect(vector.value).toEqual(before);
	});
test("a failed frame has no partial effect", () => {
	const value = { n: 0 };
	expect(() =>
		applyOps(value, [
			["s", ["n"], 1],
			["a", ["n"], "bad"],
		]),
	).toThrow(OpRefusal);
	expect(value).toEqual({ n: 0 });
});
for (const segment of ["__proto__", "constructor", "prototype"])
	test(`reserved ${segment}`, () => {
		expect(() => applyOps({}, [["s", [segment], {}]])).toThrow("unsafe_path");
		expect({}).not.toHaveProperty("polluted");
	});
for (const kind of ["valid", "invalid"] as const)
	for (const fixture of fixtures[kind])
		test(`${kind} fixture: ${fixture.name}`, () => {
			expect(validFrame(fixture.frame)).toBe(kind === "valid");
		});
