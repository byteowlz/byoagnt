// An in-process ordered channel to a host or store connection (no network), for tests, agents and tools. Frames
// arrive in order and asynchronously, as over a socket; `close()` drops it like a network failure would.
import type { Frame, OrderedChannel } from "../../client/src/index";
import type { CloseReason, Connection } from "./host";

export type Connectable = {
	connect(emit: (frame: Frame) => void, onClose?: (reason: CloseReason) => void): Connection;
};

export function loopbackChannel(target: Connectable): OrderedChannel & { close(): void } {
	let receive: (frame: unknown) => void = () => {};
	let closed: () => void = () => {};
	let live = true;
	const shut = () => {
		if (!live) return;
		live = false;
		connection.close();
		queueMicrotask(() => closed());
	};
	const connection = target.connect(
		(frame) => {
			if (live) queueMicrotask(() => live && receive(structuredClone(frame)));
		},
		() => shut(),
	);
	return {
		send(frame) {
			if (!live) throw new Error("Channel closed");
			void connection.request(structuredClone(frame)).catch(() => {});
		},
		subscribe(r, c) {
			receive = r;
			closed = c;
			return () => {
				receive = () => {};
				closed = () => {};
			};
		},
		close: shut,
	};
}
