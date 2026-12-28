import { startExample } from "./host";

const secret = process.env.BYOAGNT_SECRET;
if (!secret) throw new Error("Set BYOAGNT_SECRET through a private environment; it is never printed");
const example = await startExample({
	secret,
	storage: process.env.BYOAGNT_STORAGE ?? new URL("../../target/example-store", import.meta.url).pathname,
});
console.log(example.binding.server.url.href);
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, () => {
		if (stopping) return;
		stopping = true;
		void example.close().then(() => process.exit(0));
	});
