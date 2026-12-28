import { createHash, timingSafeEqual } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import type { Connection } from "./host";
import { limits, MalformedRequest } from "./host";
import type { Connectable } from "./loopback";
export interface WebSocketOptions {
	secret: string;
	hostname?: string;
	port?: number;
	allowRemote?: boolean;
	allowedOrigins?: readonly string[];
	maxConnections?: number;
	maxPendingRequests?: number;
	/** The contract socket's path. Default "/session". */
	path?: string;
	/** The application's own HTTP routes; undefined (or no handler) answers 404. Gets the server, e.g. for `requestIP`. */
	http?: (
		request: Request,
		server: Server<SocketState>,
	) => Response | undefined | Promise<Response | undefined>;
	/**
	 * The application's own WebSocket routes (for example speech in), behind the same origin and token checks as the
	 * contract socket. `protocol` is the subprotocol a client offers (browsers add `bearer.<secret>`).
	 */
	sockets?: Record<string, AppSocket>;
}
/** An application WebSocket route. `ws.data.route` names it. */
export interface AppSocket {
	protocol: string;
	handler: {
		open(ws: ServerWebSocket<SocketState>): void;
		message(ws: ServerWebSocket<SocketState>, data: string | Buffer): void | Promise<void>;
		close(ws: ServerWebSocket<SocketState>): void;
	};
}
export interface SocketState {
	connection?: Connection;
	pending: number;
	requests: number;
	/** Set for an application socket: its path. */
	route?: string;
	/** Free for the application socket's own state. */
	app?: unknown;
}
const digest = (value: string) => createHash("sha256").update(value).digest();
const loopback = new Set(["127.0.0.1", "::1", "localhost"]);
/**
 * Proposed Bun binding. Authentication completes in HTTP upgrade, before any contract frame. `target` is an
 * AgentHost or an AgentStore (one connection then spans its Sessions).
 */
export function serveWebSocket(target: Connectable, options: WebSocketOptions) {
	const sessionPath = options.path ?? "/session";
	const sockets = options.sockets ?? {};
	if (!/^[A-Za-z0-9_-]{32,256}$/.test(options.secret))
		throw new Error("A 32-256 character base64url bearer secret is required");
	const hostname = options.hostname ?? "127.0.0.1";
	if (!loopback.has(hostname) && !options.allowRemote)
		throw new Error("Remote binding requires explicit allowRemote");
	const expected = digest(options.secret),
		states = new Set<SocketState>();
	const maxConnections = options.maxConnections ?? 16,
		maxPending = options.maxPendingRequests ?? 32;
	if (
		!Number.isInteger(maxConnections) ||
		maxConnections < 1 ||
		!Number.isInteger(maxPending) ||
		maxPending < 1
	)
		throw new Error("Invalid binding limits");
	const server = Bun.serve<SocketState>({
		hostname,
		port: options.port ?? 0,
		async fetch(request, server) {
			const url = new URL(request.url);
			const app = Object.hasOwn(sockets, url.pathname) ? sockets[url.pathname] : undefined;
			if (url.pathname !== sessionPath && !app)
				return (await options.http?.(request, server)) ?? new Response("Not found", { status: 404 });
			if (request.method !== "GET" || url.search) return new Response("Invalid upgrade", { status: 400 });
			const origin = request.headers.get("origin");
			if (origin && origin !== server.url.origin && !(options.allowedOrigins ?? []).includes(origin))
				return new Response("Origin refused", { status: 403 });
			const protocols = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
			const protocol = app ? app.protocol : "byoagnt.v0";
			if (!protocols.includes(protocol)) return new Response("Protocol required", { status: 400 });
			const authorization = request.headers.get("authorization");
			const browserTokens = protocols.filter((p) => p.startsWith("bearer."));
			if (browserTokens.length > 1 || (authorization && browserTokens.length))
				return new Response("Unauthorized", { status: 401 });
			const candidate = authorization?.startsWith("Bearer ")
				? authorization.slice(7)
				: browserTokens[0]?.slice(7);
			if (!candidate || !timingSafeEqual(digest(candidate), expected))
				return new Response("Unauthorized", { status: 401 });
			if (states.size >= maxConnections) return new Response("Capacity reached", { status: 503 });
			const state: SocketState = { pending: 0, requests: 0, ...(app ? { route: url.pathname } : {}) };
			states.add(state);
			if (server.upgrade(request, { data: state, headers: { "Sec-WebSocket-Protocol": protocol } })) return;
			states.delete(state);
			return new Response("Invalid upgrade", { status: 400 });
		},
		websocket: {
			// Requests over the contract limit are answered too_large; only far larger ones close.
			maxPayloadLength: 2 * limits.request,
			backpressureLimit: 2 * limits.frame,
			closeOnBackpressureLimit: false,
			open(ws: ServerWebSocket<SocketState>) {
				const route = ws.data.route;
				if (route) {
					sockets[route]?.handler.open(ws);
					return;
				}
				try {
					ws.data.connection = target.connect(
						(frame) => {
							const result = ws.send(JSON.stringify(frame));
							if (result === 0) {
								ws.data.connection?.close();
								ws.close(1013, "Backpressure");
							}
						},
						(reason) =>
							ws.close(1008, reason === "duplicate_id" ? "Reused request id" : "Request without a usable id"),
					);
				} catch {
					ws.close(1011, "Unavailable");
				}
			},
			message(ws, message) {
				const route = ws.data.route;
				if (route) {
					void Promise.resolve(sockets[route]?.handler.message(ws, message)).catch(() =>
						ws.close(1011, "Unavailable"),
					);
					return;
				}
				if (typeof message !== "string") {
					ws.close(1003, "Text frames required");
					return;
				}
				if (ws.data.pending >= maxPending || ++ws.data.requests > 10000) {
					ws.close(1013, "Capacity reached");
					return;
				}
				let frame: unknown;
				try {
					frame = JSON.parse(message);
				} catch {
					ws.close(1007, "Invalid JSON");
					return;
				}
				const connection = ws.data.connection;
				if (!connection) {
					ws.close(1011, "Unavailable");
					return;
				}
				ws.data.pending++;
				void connection
					.request(frame, Buffer.byteLength(message))
					.catch((cause) => {
						if (!(cause instanceof MalformedRequest)) ws.close(1011, "Unavailable");
					})
					.finally(() => {
						ws.data.pending--;
					});
			},
			close(ws) {
				const route = ws.data.route;
				if (route) sockets[route]?.handler.close(ws);
				ws.data.connection?.close();
				states.delete(ws.data);
			},
		},
	});
	return {
		server,
		url: new URL(sessionPath.slice(1), server.url).href.replace(/^http/, "ws"),
		async close(): Promise<void> {
			// End attachments silently on transport close. The shared Session stays owned by host.
			await server.stop(true);
			for (const state of states) state.connection?.close();
			states.clear();
		},
	};
}
