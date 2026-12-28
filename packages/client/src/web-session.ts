// What a page needs over SessionClient, which is one Session with no policy: reconnect with backoff, follow the
// host's moves to the newly active Session (a fresh client on a fresh channel each time, since frame ids are per
// client), first-receipt promises for prompt / followUp / steer / write / abort, receipt callbacks, and the page
// state (connection status, whether a run is working, the transcript).
import { working } from "./messages";
import { SessionClient, type SessionClientOptions, type SessionState } from "./session";
import type { Entry, OrderedChannel, Receipt, View } from "./types";
import { webSocketChannel } from "./websocket";

export type ConnectionStatus = "connecting" | "attached" | "reconnecting" | "closed";
/**
 * What a page renders: byoagnt's Session state with the view absent (not null) before the first one, plus the
 * connection status, whether a run is working, and `transcript`, the held entries under one name.
 */
export type PageState = Omit<SessionState, "view"> & {
	view?: View;
	status: ConnectionStatus;
	working: boolean;
	transcript: readonly Entry[];
};

/** A channel the session can close itself (to drop or replace a connection). */
export type OwnedChannel = OrderedChannel & { close(): void };

/**
 * Opens the host's contract socket for a browser page: subprotocol `byoagnt.v0` with the token as `bearer.<token>`
 * (browsers cannot set headers). Resolves once open; rejects when the socket closes or fails before that, so the
 * session retries with backoff.
 */
export function socketOpener(
	url: string,
	token: string,
	make: (url: string, protocols: string[]) => WebSocket = (u, p) => new WebSocket(u, p),
) {
	return () =>
		new Promise<OwnedChannel>((resolve, reject) => {
			const socket = make(url, ["byoagnt.v0", `bearer.${token}`]);
			const failed = () => reject(new Error("socket closed before it opened"));
			socket.addEventListener("close", failed, { once: true });
			socket.addEventListener("error", failed, { once: true });
			socket.addEventListener(
				"open",
				() => {
					socket.removeEventListener("close", failed);
					socket.removeEventListener("error", failed);
					resolve({ ...webSocketChannel(socket), close: () => socket.close() });
				},
				{ once: true },
			);
		});
}

export type WebSessionOptions = {
	/** The Session to start on (the host's active one). */
	session: string;
	/** Open an authenticated ordered channel, e.g. a WebSocket to `/session`; called again to reconnect and after a move. */
	open: () => Promise<OwnedChannel>;
	/** Follow `kit.moved` to the newly active Session (default true). */
	followMoves?: boolean;
	/** Reconnect backoff; default 250 ms doubling to 8 s. */
	reconnect?: { initialMs?: number; maxMs?: number };
	/** Passed to each SessionClient (window, page size, cache + host). */
	client?: SessionClientOptions;
};

export class WebSession {
	private client: SessionClient;
	private channel: OwnedChannel | undefined;
	private offClient: Array<() => void> = [];
	private listeners = new Set<(state: PageState) => void>();
	private receiptListeners = new Set<(r: Receipt) => void>();
	private moveListeners = new Set<(to: string) => void>();
	private seen = new Map<string, string>();
	private closed = false;
	private delay: number;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private generation = 0;
	private attachedOnce = false;
	private page: PageState;
	private attachWaiters: Array<() => void> = [];

	constructor(private readonly o: WebSessionOptions) {
		this.delay = o.reconnect?.initialMs ?? 250;
		this.client = this.bind(o.session);
		this.page = this.derive(this.client.snapshot);
		void this.connect();
	}

	get session(): string {
		return this.client.session;
	}
	get state(): PageState {
		return this.page;
	}
	/** Resolves once the Session is attached (at once when it is). */
	attached(): Promise<void> {
		if (this.page.status === "attached") return Promise.resolve();
		return new Promise((resolve) => this.attachWaiters.push(resolve));
	}

	subscribe(listener: (state: PageState) => void): () => void {
		this.listeners.add(listener);
		listener(this.state);
		return () => this.listeners.delete(listener);
	}
	/** Every new status of a request's receipt, across Session switches. */
	onReceipt(listener: (r: Receipt) => void): () => void {
		this.receiptListeners.add(listener);
		return () => this.receiptListeners.delete(listener);
	}
	/** The host made another Session active; called before this session follows (when it follows). */
	onMoved(listener: (to: string) => void): () => void {
		this.moveListeners.add(listener);
		return () => this.moveListeners.delete(listener);
	}

	prompt(text: string, opts: { requestId?: string } = {}) {
		return this.first(this.client.submit("prompt", text, ...(opts.requestId ? [opts.requestId] : [])));
	}
	followUp(text: string, opts: { requestId?: string } = {}) {
		return this.first(this.client.submit("follow_up", text, ...(opts.requestId ? [opts.requestId] : [])));
	}
	steer(text: string, opts: { requestId?: string } = {}) {
		return this.first(this.client.submit("steer", text, ...(opts.requestId ? [opts.requestId] : [])));
	}
	write(kind: string, data?: unknown, opts: { requestId?: string } = {}) {
		return this.first(this.client.write(kind, data, ...(opts.requestId ? [opts.requestId] : [])));
	}
	abort(opts: { requestId?: string } = {}) {
		return this.first(this.client.abort(...(opts.requestId ? [opts.requestId] : [])));
	}

	/** Move to another Session: a fresh client on a fresh channel. */
	async switchSession(session: string): Promise<void> {
		if (session === this.session || this.closed) return;
		this.unbind();
		this.attachedOnce = false;
		this.client = this.bind(session);
		this.publish(this.client.snapshot);
		await this.connect();
	}

	/** Drop the connection as a network failure would; the session reconnects by itself. */
	dropConnection(): void {
		this.channel?.close();
	}

	close(): void {
		this.closed = true;
		if (this.timer) clearTimeout(this.timer);
		this.unbind();
		this.page = { ...this.page, status: "closed" };
		this.listeners.clear();
		this.receiptListeners.clear();
		this.moveListeners.clear();
	}

	private bind(session: string): SessionClient {
		const client = new SessionClient(session, this.o.client ?? {});
		this.offClient = [
			client.subscribe((state) => this.publish(state)),
			client.onMoved((to) => {
				for (const l of this.moveListeners) l(to);
				if (this.o.followMoves !== false) void this.switchSession(to);
			}),
		];
		return client;
	}

	private unbind(): void {
		for (const off of this.offClient) off();
		this.offClient = [];
		this.generation++;
		const channel = this.channel;
		this.channel = undefined;
		this.client.disconnect();
		channel?.close();
	}

	private derive(state: SessionState): PageState {
		const attached = state.connected && state.attachment !== null;
		if (attached) this.attachedOnce = true;
		const status: ConnectionStatus = this.closed
			? "closed"
			: attached
				? "attached"
				: this.attachedOnce
					? "reconnecting"
					: "connecting";
		const { view, ...rest } = state;
		return { ...rest, ...(view ? { view } : {}), status, working: working(state), transcript: state.entries };
	}

	private publish(state: SessionState): void {
		this.page = this.derive(state);
		for (const [id, r] of Object.entries(state.receipts)) {
			if (this.seen.get(id) === r.status) continue;
			this.seen.set(id, r.status);
			for (const l of this.receiptListeners) l(r);
		}
		if (this.page.status === "attached") for (const w of this.attachWaiters.splice(0)) w();
		for (const l of this.listeners) l(this.page);
	}

	private async connect(): Promise<void> {
		if (this.closed) return;
		const generation = this.generation;
		let channel: OwnedChannel;
		try {
			channel = await this.o.open();
		} catch {
			this.retry(generation);
			return;
		}
		if (this.closed || generation !== this.generation) {
			channel.close();
			return;
		}
		const client = this.client;
		// Learn about the close through the channel: reconnect unless this channel was replaced on purpose.
		const watched: OwnedChannel = {
			send: (f) => channel.send(f),
			close: () => channel.close(),
			subscribe: (receive, closed) =>
				channel.subscribe(receive, () => {
					closed();
					if (this.channel === watched && client === this.client) {
						this.channel = undefined;
						this.retry(this.generation);
					}
				}),
		};
		this.channel = watched;
		client.connect(watched);
		this.delay = this.o.reconnect?.initialMs ?? 250;
	}

	private retry(generation: number): void {
		if (this.closed || generation !== this.generation || this.timer) return;
		const wait = this.delay;
		this.delay = Math.min(this.delay * 2, this.o.reconnect?.maxMs ?? 8000);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (generation === this.generation) void this.connect();
		}, wait);
	}

	/** Resolves with the request's first receipt (queued, placed, done or unanswered). */
	private first(requestId: string): Promise<Receipt> {
		const now = this.client.snapshot.receipts[requestId];
		if (now) return Promise.resolve(now);
		return new Promise((resolve) => {
			const off = this.onReceipt((r) => {
				if (r.request_id !== requestId) return;
				off();
				resolve(r);
			});
		});
	}
}
