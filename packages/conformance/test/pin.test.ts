import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle, checkContract } from "../../../scripts/check-contract";

test("pinned bundle is unchanged", () => expect(checkContract()).toBe(18));
for (const kind of ["modify", "add", "remove", "manifest", "symlink"])
	test(`detects ${kind}`, () => {
		const dir = mkdtempSync(join(tmpdir(), "byoagnt-pin-"));
		try {
			cpSync(bundle, dir, { recursive: true });
			if (kind === "modify") writeFileSync(join(dir, "spec.md"), "changed");
			if (kind === "add") writeFileSync(join(dir, "extra"), "changed");
			if (kind === "remove") rmSync(join(dir, "spec.md"));
			if (kind === "manifest") writeFileSync(join(dir, "manifest.json"), "{}");
			if (kind === "symlink") {
				rmSync(join(dir, "spec.md"));
				symlinkSync(join(bundle, "spec.md"), join(dir, "spec.md"));
			}
			expect(() => checkContract(dir)).toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
