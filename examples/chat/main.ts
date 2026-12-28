import { startChat } from "./host";

const secret = process.env.BYOAGNT_SECRET;
if (!secret) throw new Error("Set BYOAGNT_SECRET through a private environment; it is never printed");
const port = process.env.BYOAGNT_PORT ? Number(process.env.BYOAGNT_PORT) : undefined;
const chat = await startChat({
	secret,
	storage: process.env.BYOAGNT_STORAGE ?? new URL("../../target/chat-store", import.meta.url).pathname,
	...(port === undefined ? {} : { port }),
});
console.log(chat.binding.server.url.href);
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, () => {
		if (stopping) return;
		stopping = true;
		void chat.close().then(() => process.exit(0));
	});
