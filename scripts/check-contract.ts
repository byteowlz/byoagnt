import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pin from "../contract/pin.json";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const bundle = new URL("../contract/session-view/v0", import.meta.url).pathname;
export function checkContract(root = bundle): number {
	const files = new Map<string, string>();
	function walk(dir: string, prefix = ""): void {
		if (lstatSync(dir).isSymbolicLink()) throw new Error("Contract symlink");
		for (const name of readdirSync(dir)) {
			const path = join(dir, name),
				rel = prefix + name,
				stat = lstatSync(path);
			if (stat.isSymbolicLink()) throw new Error("Contract symlink");
			if (stat.isDirectory()) walk(path, `${rel}/`);
			else if (stat.isFile()) files.set(rel, sha(readFileSync(path)));
			else throw new Error("Contract special file");
		}
	}
	walk(root);
	if (files.get("manifest.json") !== pin.manifest_sha256) throw new Error("Manifest differs from pin");
	const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as {
		files: Record<string, string>;
	};
	files.delete("manifest.json");
	if (files.size !== Object.keys(manifest.files).length) throw new Error("Contract file set differs");
	for (const [name, hash] of Object.entries(manifest.files)) {
		if (files.get(name) !== hash) throw new Error(`Contract file differs: ${name}`);
	}
	return files.size + 1;
}
if (import.meta.main) {
	console.log(`Contract pin verified (${checkContract()} files at ${pin.commit.slice(0, 9)})`);
}
