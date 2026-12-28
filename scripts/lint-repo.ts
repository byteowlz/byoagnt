import { readFileSync } from "node:fs";
import { Glob } from "bun";

const forbidden = "byo" + "a";
for (const path of new Glob("**/*").scanSync({ onlyFiles: true })) {
	if (path.startsWith("node_modules/") || path.startsWith("target/") || path.startsWith(".git/")) continue;
	const source = readFileSync(path, "utf8");
	if (new RegExp(`${forbidden}(?!gnt)`).test(source)) throw new Error(`Stale kit name: ${path}`);
}
