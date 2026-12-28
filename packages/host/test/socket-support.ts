import type { Frame } from "@byoagnt/client";
import { until } from "./support";
export function connectSocket(
	url: string,
	protocols: string[],
	headers: Record<string, string> = {},
): WebSocket {
	const Constructor = WebSocket as unknown as { new (url: string, options: Bun.WebSocketOptions): WebSocket };
	return new Constructor(url, { protocols, headers });
}
export async function socketPeer(url: string, secret: string, headers: Record<string, string> = {}) {
	const ws = connectSocket(url, ["byoagnt.v0", `bearer.${secret}`], headers);
	const frames: Frame[] = [];
	let closed = false;
	ws.addEventListener("close", () => {
		closed = true;
	});
	ws.addEventListener("message", (event) => {
		frames.push(JSON.parse(String(event.data)) as Frame);
	});
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve(), { once: true });
		ws.addEventListener("error", () => reject(new Error("Socket open failed")), { once: true });
	});
	let id = 0;
	return {
		ws,
		frames,
		get closed() {
			return closed;
		},
		async request(frame: Frame): Promise<Frame> {
			const request = { ...frame, id: frame.id ?? `ws_${++id}` };
			ws.send(JSON.stringify(request));
			await until(() => frames.some((f) => f.id === request.id), "socket reply");
			return frames.find((f) => f.id === request.id) as Frame;
		},
		async close() {
			ws.close();
			await until(() => closed, "socket close");
		},
	};
}
export const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
