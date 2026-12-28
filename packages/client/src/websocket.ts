import type { OrderedChannel } from "./types";
/** Adapt an already-open, authenticated browser-compatible WebSocket. Own its lifecycle externally. */
export function webSocketChannel(socket: WebSocket): OrderedChannel {
	return {
		send(frame) {
			if (socket.readyState !== 1) throw new Error("Socket not open");
			socket.send(JSON.stringify(frame));
		},
		subscribe(receive, closed) {
			const message = (event: MessageEvent) => {
				if (typeof event.data !== "string") {
					socket.close(1003, "Text frames required");
					return;
				}
				let frame: unknown;
				try {
					frame = JSON.parse(event.data);
				} catch {
					socket.close(1007, "Invalid JSON");
					return;
				}
				receive(frame);
			};
			socket.addEventListener("message", message);
			socket.addEventListener("close", closed);
			return () => {
				socket.removeEventListener("message", message);
				socket.removeEventListener("close", closed);
			};
		},
	};
}
