import type { CacheKey, CacheRecord, RequestSource, SessionCache } from "./cache";
import { applyOps } from "./ops";
import { validFrame, validView } from "./schema";
import { type Gap, Transcript, type TranscriptRow } from "./transcript";
import type { Entry, Frame, OrderedChannel, Receipt, View, Window } from "./types";

/**
 * A request id (UUID v4 format) that also works on plain-HTTP pages, where `crypto.randomUUID()` does not exist:
 * only `crypto.getRandomValues()` is available outside secure contexts.
 */
export function randomRequestId(): string {
	const b = crypto.getRandomValues(new Uint8Array(16));
	b[6] = ((b[6] as number) & 0x0f) | 0x40;
	b[8] = ((b[8] as number) & 0x3f) | 0x80;
	const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** An input or write shown at once under its request id, until the entry its receipt names arrives. */
export interface PendingItem {
	readonly kind: "pending";
	readonly request_id: string;
	/** The request as sent: a `submit` or `write` frame without its connection id. */
	readonly request: Frame;
	readonly receipt?: Receipt;
	/** Original request provenance, including quarantined cross-store operations. */
	readonly source: RequestSource;
}
export type TranscriptItem = TranscriptRow | PendingItem;
export interface SessionState {
	connected: boolean;
	attachment: string | null;
	seq: number;
	/** The wire view, exact for hash replay. Never merged with cached entries. */
	view: View | null;
	/** The `store` of the host's storage, from `attached` or the cache. */
	store: string | null;
	/** The transcript comes from the cache; no live base has arrived yet. */
	cached: boolean;
	/** Every entry held, from views, pages and the cache, in id order. */
	entries: Entry[];
	/** What to render: "earlier" first when older entries may exist, entries with gaps in place, pending sends last. */
	items: TranscriptItem[];
	gaps: Gap[];
	gap: boolean;
	/** Older entries may exist: `loadEarlier()` reads them. */
	earlier: boolean;
	loading: { earlier: boolean; gaps: number };
	retired: boolean;
	receipts: Record<string, Receipt>;
	/** Original operations with unknown outcomes; never replayed or settled on this store. */
	uncertain: Array<{ request_id: string; request: Frame; source: RequestSource }>;
	error: Frame | null;
}
export interface SessionClientOptions {
	window?: Window;
	/** Cache key part naming the host, for example its origin. Required with `cache`. */
	host?: string;
	cache?: SessionCache;
	/** Entries per `read_entries` page, 1 to 200; default 50. */
	pageSize?: number;
}
/** A `read_entries` refusal or a page the client could not accept. */
export class ReadError extends Error {
	constructor(readonly code: string) {
		super(`read_entries: ${code}`);
	}
}
interface Page {
	items: Entry[];
	next?: string;
}
interface Query {
	min?: number;
	max?: number;
	order: "ascending" | "descending";
}
interface Tracked {
	frame: Frame;
	settled: boolean;
	source: RequestSource;
}
const sourceForStore = (store: string | null): RequestSource =>
	store === null ? { state: "unsent" } : { state: "store", store };
function bindSource(source: RequestSource, store: string): RequestSource {
	if (source.state === "unsent") return sourceForStore(store);
	if (source.state === "store" && source.store !== store) return { state: "uncertain", store: source.store };
	return source;
}
function restoredSource(record: CacheRecord, id: string): RequestSource {
	const source =
		record.sources && Object.hasOwn(record.sources, id)
			? record.sources[id]
			: record.store === null
				? undefined
				: sourceForStore(record.store);
	// A crash may have happened after first send but before its binding was saved.
	if (!source || source.state === "unsent") return { state: "uncertain", store: null };
	return structuredClone(source);
}
const terminal = (s: string) => s === "done" || s === "unanswered";
const shown = (frame: Frame) => frame.type === "submit" || frame.type === "write";
const definitive = (code: unknown) => code !== "unavailable" && code !== "unknown_request";
const purging = (code: unknown) => code === "denied" || code === "unknown_session";

export class SessionClient {
	readonly window: Window;
	private readonly cache: SessionCache | undefined;
	private readonly key: CacheKey | undefined;
	private readonly pageSize: number;
	private channel: OrderedChannel | undefined;
	private unsubscribe: (() => void) | undefined;
	private counter = 0;
	private listeners = new Set<(state: SessionState) => void>();
	private requests = new Map<string, Tracked>();
	private correlation = new Map<string, string>();
	private reads = new Map<string, { resolve: (page: Page) => void; reject: (cause: Error) => void }>();
	private transcript = new Transcript();
	private receipts: Record<string, Receipt> = {};
	private store: string | null = null;
	private restoring: Promise<boolean> | undefined;
	private filling = new Map<string, Promise<void>>();
	private earlierLoad: Promise<void> | undefined;
	private earlierScan: { max: number; cursor: string; low: number | undefined } | undefined;
	private saving: Promise<void> = Promise.resolve();
	private dirty = false;
	private generation = 0;
	private state = {
		connected: false,
		attachment: null as string | null,
		seq: 0,
		view: null as View | null,
		cached: false,
		retired: false,
		error: null as Frame | null,
	};
	private attachId: string | undefined;
	constructor(
		readonly session: string,
		options: SessionClientOptions = {},
	) {
		this.window = options.window ?? {};
		const pageSize = options.pageSize ?? 50;
		if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200)
			throw new RangeError("pageSize must be 1 to 200");
		this.pageSize = pageSize;
		if (options.cache) {
			if (!options.host) throw new Error("A cache needs the host it belongs to");
			this.cache = options.cache;
			this.key = { host: options.host, session };
		}
	}
	get snapshot(): SessionState {
		const t = this.transcript;
		const items: TranscriptItem[] = [...t.items];
		for (const [id, tracked] of this.requests) {
			if (!shown(tracked.frame) || this.landed(id)) continue;
			const receipt = Object.hasOwn(this.receipts, id) ? this.receipts[id] : undefined;
			items.push({
				kind: "pending",
				request_id: id,
				request: structuredClone(tracked.frame),
				...(receipt ? { receipt: structuredClone(receipt) } : {}),
				source: structuredClone(tracked.source),
			});
		}
		return {
			...this.state,
			view: structuredClone(this.state.view),
			error: structuredClone(this.state.error),
			store: this.store,
			entries: [...t.entries],
			items,
			gaps: [...t.gaps],
			gap: t.gaps.length > 0,
			earlier: t.earlierBound !== undefined,
			loading: { earlier: this.earlierLoad !== undefined, gaps: this.filling.size },
			receipts: structuredClone(this.receipts),
			uncertain: [...this.requests]
				.filter(([, t]) => !t.settled && t.source.state === "uncertain")
				.map(([request_id, t]) => ({
					request_id,
					request: structuredClone(t.frame),
					source: structuredClone(t.source),
				})),
		};
	}
	subscribe(listener: (state: SessionState) => void): () => void {
		this.listeners.add(listener);
		listener(this.snapshot);
		return () => this.listeners.delete(listener);
	}
	private moveListeners = new Set<(to: string) => void>();
	/** Entries up to this id were in the Session when this client first saw its window: older moves never notify. */
	private movesFrom: number | undefined;
	/**
	 * Called when a `kit.moved` entry `{ to }` arrives after this client first saw the Session: the host made another
	 * Session active (the catalog interim byoagnt's AgentStore writes). The client stays on its Session; following is
	 * the application's decision.
	 */
	onMoved(listener: (to: string) => void): () => void {
		this.moveListeners.add(listener);
		return () => this.moveListeners.delete(listener);
	}
	private checkMoves(): void {
		if (!this.state.view) return;
		const entries = this.transcript.entries;
		const newest = entries.reduce((max, e) => Math.max(max, e.id), 0);
		if (this.movesFrom === undefined) {
			this.movesFrom = newest;
			return;
		}
		const from = this.movesFrom;
		if (newest <= from) return;
		this.movesFrom = newest;
		for (const e of [...entries].sort((a, b) => a.id - b.id)) {
			if (e.id <= from || e.kind !== "kit.moved") continue;
			const to = (e as { data?: { to?: unknown } }).data?.to;
			if (typeof to === "string") for (const listener of this.moveListeners) listener(to);
		}
	}
	private publish(): void {
		this.checkMoves();
		if (this.listeners.size === 0) return;
		const snapshot = this.snapshot;
		for (const listener of this.listeners) listener(snapshot);
	}
	private send(body: Frame, id = `c_${++this.counter}`): string {
		if (!this.channel) throw new Error("Client disconnected");
		if (typeof body.request_id === "string") this.correlation.set(id, body.request_id);
		this.channel.send({ ...body, id });
		return id;
	}

	/**
	 * Fast start: load this host and Session's cache and show it before any frame arrives.
	 * Call before `connect`; a `connect` made meanwhile attaches once the cache is loaded,
	 * with `from` right after the newest cached entry.
	 */
	restore(): Promise<boolean> {
		if (!this.cache || !this.key) return Promise.resolve(false);
		const cache = this.cache,
			key = this.key,
			generation = this.generation;
		this.restoring ??= (async () => {
			let record: CacheRecord | undefined;
			try {
				record = await cache.load(key);
			} catch {
				return false;
			}
			if (record?.v !== 1 || generation !== this.generation || this.transcript.begun) return false;
			this.transcript = Transcript.from(record.transcript);
			this.store = record.store;
			const live = this.requests;
			this.requests = new Map();
			for (const frame of record.requests)
				if (typeof frame.request_id === "string")
					this.requests.set(frame.request_id, {
						frame,
						settled: false,
						source: restoredSource(record, frame.request_id),
					});
			for (const [id, tracked] of live) this.requests.set(id, tracked);
			this.receipts = { ...record.receipts, ...this.receipts };
			for (const [id, receipt] of Object.entries(record.receipts))
				if (terminal(receipt.status) && this.requests.has(id))
					(this.requests.get(id) as Tracked).settled = true;
			this.prune();
			this.state.cached = this.transcript.entries.length > 0 || this.requests.size > 0;
			return true;
		})().finally(() => {
			this.restoring = undefined;
			this.publish();
		});
		return this.restoring;
	}
	/** Explicitly bind a new authenticated channel; old attachment ids are never reused. */
	connect(channel: OrderedChannel): void {
		this.disconnect();
		this.channel = channel;
		this.state.connected = true;
		this.unsubscribe = channel.subscribe(
			(frame) => this.receive(frame),
			() => this.disconnect(),
		);
		const start = () => {
			if (this.channel !== channel) return;
			this.attach();
			// Effects wait for the matching attached response and its validated store.
			this.publish();
		};
		if (this.restoring) void this.restoring.then(start);
		else start();
		this.publish();
	}
	disconnect(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.channel = undefined;
		this.attachId = undefined;
		this.correlation.clear();
		const reads = [...this.reads.values()];
		this.reads.clear();
		for (const read of reads) read.reject(new ReadError("disconnected"));
		this.state.connected = false;
		this.state.attachment = null;
		this.state.seq = 0;
		this.publish();
	}
	attach(): void {
		if (this.attachId) return;
		if (this.state.attachment) this.detach();
		const newest = this.transcript.newest;
		const window = { ...this.window, ...(newest === undefined ? {} : { from: newest + 1 }) };
		const id = `c_${++this.counter}`;
		this.attachId = id;
		this.send(
			{ type: "attach", v: 0, session: this.session, ...(Object.keys(window).length ? { window } : {}) },
			id,
		);
	}
	detach(): void {
		if (this.state.attachment && this.channel)
			this.send({ type: "detach", attachment: this.state.attachment });
		this.state.attachment = null;
		this.state.seq = 0;
		this.publish();
	}
	private resync(): void {
		this.detach();
		if (this.channel && !this.attachId) this.attach();
	}
	submit(
		kind: "prompt" | "steer" | "follow_up",
		text: string,
		requestId: string = randomRequestId(),
	): string {
		return this.effect({
			type: "submit",
			session: this.session,
			request_id: requestId,
			input: { kind, text },
		});
	}
	write(kind: string, data?: unknown, requestId: string = randomRequestId()): string {
		return this.effect({
			type: "write",
			session: this.session,
			request_id: requestId,
			entry: { kind, ...(data === undefined ? {} : { data }) },
		});
	}
	abort(requestId: string = randomRequestId()): string {
		return this.effect({ type: "abort", session: this.session, request_id: requestId });
	}
	/** Instant send: the request is tracked, shown and cached at once, and sent now or on connect. */
	private effect(frame: Frame): string {
		const requestId = frame.request_id as string;
		const previous = this.requests.get(requestId);
		if (previous?.source.state === "uncertain")
			throw new Error("Original request outcome is unknown on this store");
		this.requests.delete(requestId);
		this.requests.set(requestId, {
			frame: structuredClone(frame),
			settled: false,
			source: sourceForStore(this.store),
		});
		this.state.error = null;
		if (this.state.attachment) this.resend(requestId);
		this.persist();
		this.publish();
		return requestId;
	}
	query(requestId: string): void {
		if (!this.state.attachment || this.requests.get(requestId)?.source.state === "uncertain")
			throw new Error("No matching store attachment for this request");
		this.send({ type: "receipt_query", session: this.session, request_id: requestId });
	}
	resend(requestId: string): void {
		const tracked = this.requests.get(requestId);
		if (!tracked || tracked.settled) throw new Error("No unsettled request to resend");
		if (tracked.source.state === "uncertain")
			throw new Error("Original request outcome is unknown on this store");
		if (!this.state.attachment || tracked.source.state !== "store" || tracked.source.store !== this.store)
			return;
		this.send(tracked.frame);
	}
	/**
	 * Whether the entry a request's receipt names has its place in the transcript: held, or at or
	 * below the newest id the transcript reaches, so it lies in a gap or in the earlier range and
	 * shows there once read. A receipt may name an entry below the window that no view delivers.
	 */
	private landed(requestId: string): boolean {
		if (this.requests.get(requestId)?.source.state === "uncertain") return false;
		const receipt = Object.hasOwn(this.receipts, requestId) ? this.receipts[requestId] : undefined;
		if (typeof receipt?.entry !== "number") return false;
		const newest = this.transcript.newest;
		return this.transcript.has(receipt.entry) || (newest !== undefined && receipt.entry <= newest);
	}
	/** Forget settled requests that are no longer shown. */
	private prune(): void {
		for (const [id, tracked] of this.requests) {
			if (!tracked.settled || tracked.source.state === "uncertain") continue;
			const receipt = this.receipts[id];
			if (!shown(tracked.frame) || this.landed(id) || typeof receipt?.entry !== "number")
				this.requests.delete(id);
		}
	}

	/** Read one page of committed entries; resolves with the `entries` reply. */
	private read(query: Query, cursor: string | undefined): Promise<Page> {
		return new Promise<Page>((resolve, reject) => {
			const id = this.send({
				type: "read_entries",
				session: this.session,
				...query,
				limit: this.pageSize,
				...(cursor === undefined ? {} : { cursor }),
			});
			this.reads.set(id, {
				resolve: (page) => {
					const ids = page.items.map((e) => e.id);
					const inside = ids.every(
						(e) => (query.min === undefined || e >= query.min) && (query.max === undefined || e <= query.max),
					);
					const ordered = ids.every((e, i) =>
						i === 0
							? true
							: query.order === "ascending"
								? e > (ids[i - 1] as number)
								: e < (ids[i - 1] as number),
					);
					if (!inside || !ordered || ids.length > this.pageSize) reject(new ReadError("invalid_page"));
					else resolve(page);
				},
				reject,
			});
		});
	}
	/**
	 * Fill a gap (default: the oldest) with ascending reads from its start, following the cursor
	 * until `next` is absent. Concurrent calls for the same gap share one load.
	 */
	fillGap(gap: Gap | undefined = this.transcript.gaps[0]): Promise<void> {
		if (!gap) return Promise.resolve();
		const current = this.overlapping(gap);
		if (!current) return Promise.resolve();
		const key = `${current.after}:${current.upTo}`;
		const running = this.filling.get(key);
		if (running) return running;
		const generation = this.generation;
		const transcript = this.transcript;
		const load = (async () => {
			let target = current,
				known = target.after,
				cursor: string | undefined,
				restarted = false;
			let query: Query = { min: target.after + 1, max: target.upTo - 1, order: "ascending" };
			for (;;) {
				let page: Page;
				try {
					page = await this.read(query, cursor);
				} catch (cause) {
					// Cursor lifetime is not promised: restart once from our own bounds.
					if (!(cause instanceof ReadError) || cause.code !== "invalid" || !cursor || restarted) throw cause;
					const again = this.overlapping(target);
					if (!again) return;
					target = again;
					known = target.after;
					cursor = undefined;
					restarted = true;
					query = { min: target.after + 1, max: target.upTo - 1, order: "ascending" };
					continue;
				}
				if (generation !== this.generation || transcript !== this.transcript) return;
				const more = page.next !== undefined && page.items.length > 0;
				if (transcript.coverAscending(known, query.max as number, page.items, more)) {
					this.persist();
					this.publish();
				}
				if (!more) return;
				known = (page.items.at(-1) as Entry).id;
				cursor = page.next;
			}
		})().finally(() => {
			this.filling.delete(key);
			this.publish();
		});
		this.filling.set(key, load);
		this.publish();
		return load;
	}
	private overlapping(gap: Gap): Gap | undefined {
		const gaps = this.transcript.gaps;
		return (
			gaps.find((g) => g.after === gap.after && g.upTo === gap.upTo) ??
			gaps.find((g) => g.after < gap.upTo && gap.after < g.upTo)
		);
	}
	/**
	 * Load one page of earlier entries, newest first, below the oldest held. Repeated calls
	 * follow the cursor with the same bounds until `next` is absent; then the start is known.
	 */
	loadEarlier(): Promise<void> {
		if (this.earlierLoad) return this.earlierLoad;
		const low = this.transcript.earlierBound;
		if (low === undefined) return Promise.resolve();
		const generation = this.generation;
		const transcript = this.transcript;
		this.earlierLoad = (async () => {
			let scan = this.earlierScan?.low === low ? this.earlierScan : undefined;
			let page: Page;
			try {
				page = await this.read({ max: scan?.max ?? low, order: "descending" }, scan?.cursor);
			} catch (cause) {
				if (!(cause instanceof ReadError) || cause.code !== "invalid" || !scan) throw cause;
				scan = undefined;
				this.earlierScan = undefined;
				page = await this.read({ max: low, order: "descending" }, undefined);
			}
			if (generation !== this.generation || transcript !== this.transcript) return;
			const more = page.next !== undefined && page.items.length > 0;
			transcript.coverDescending(low, page.items, more);
			this.earlierScan =
				more && page.next !== undefined
					? { max: scan?.max ?? low, cursor: page.next, low: transcript.earlierBound }
					: undefined;
			this.persist();
		})().finally(() => {
			this.earlierLoad = undefined;
			this.publish();
		});
		this.publish();
		return this.earlierLoad;
	}

	/** Purge: forget everything held for this Session and delete its cache. */
	purge(): Promise<void> {
		if ([...this.requests.values()].some((t) => !t.settled))
			this.state.error = {
				...(this.state.error ?? { type: "error", code: "purged" }),
				outcome_unknown: true,
			};
		this.state.attachment = null;
		this.state.view = null;
		this.state.seq = 0;
		this.attachId = undefined;
		this.correlation.clear();
		for (const read of this.reads.values()) read.reject(new ReadError("purged"));
		this.reads.clear();
		this.generation++;
		this.transcript = new Transcript();
		this.requests.clear();
		this.receipts = {};
		this.store = null;
		this.earlierScan = undefined;
		this.state.cached = false;
		this.dirty = false;
		const cache = this.cache,
			key = this.key;
		this.saving = this.saving.then(async () => {
			if (cache && key) await cache.remove(key).catch(() => {});
		});
		this.publish();
		return this.saving;
	}
	/** Resolves once every change so far is written to the cache. */
	flush(): Promise<void> {
		return this.saving;
	}
	private persist(): void {
		if (!this.cache || !this.key || this.dirty) return;
		this.dirty = true;
		const cache = this.cache,
			key = this.key,
			generation = this.generation;
		this.saving = this.saving.then(async () => {
			await Promise.resolve();
			if (!this.dirty || generation !== this.generation) return;
			this.dirty = false;
			const requests = [...this.requests.values()].map((t) => t.frame);
			// Receipts are small and say how each held input ended, so a reload still shows it.
			const record: CacheRecord = {
				v: 1,
				store: this.store,
				transcript: this.transcript.toRecord(),
				requests,
				sources: Object.fromEntries([...this.requests].map(([id, t]) => [id, t.source])),
				receipts: this.receipts,
			};
			await cache.save(key, record).catch(() => {});
		});
	}

	/** Ordered frame entry point, also useful for deterministic transcript replay. */
	receive(raw: unknown): void {
		if (!validFrame(raw, "host")) {
			this.state.error = { type: "error", code: "invalid" };
			this.resync();
			return;
		}
		const frame = raw as Frame;
		const requestId = typeof frame.id === "string" ? this.correlation.get(frame.id) : undefined;
		const read = typeof frame.id === "string" ? this.reads.get(frame.id) : undefined;
		if (typeof frame.id === "string") {
			this.correlation.delete(frame.id);
			this.reads.delete(frame.id);
		}
		switch (frame.type) {
			case "attached":
				if (frame.session !== this.session) return;
				if (frame.id !== this.attachId) return;
				this.attachId = undefined;
				this.state.attachment = frame.attachment as string;
				this.state.seq = 0;
				this.state.retired = false;
				if (this.store !== frame.store) {
					// Entry ids of another store may name other content: drop the cache.
					if (this.store !== null) this.dropTranscript();
					this.store = frame.store as string;
					this.persist();
				}
				for (const tracked of this.requests.values())
					tracked.source = bindSource(tracked.source, this.store as string);
				if ([...this.requests.values()].some((t) => !t.settled && t.source.state === "uncertain"))
					this.state.error = { type: "error", code: "store_changed_outcome_unknown" };
				for (const [id, tracked] of this.requests) {
					if (tracked.settled || tracked.source.state === "uncertain") continue;
					this.resend(id);
					this.query(id);
				}
				this.persist();
				break;
			case "view": {
				if (frame.attachment !== this.state.attachment) return;
				if (
					frame.seq !== this.state.seq + 1 ||
					(frame.seq === 1 && (frame.ops as unknown[][])[0]?.[0] !== "r")
				) {
					this.resync();
					return;
				}
				let next: unknown;
				try {
					next = applyOps(this.state.view, frame.ops);
				} catch {
					this.resync();
					return;
				}
				if (!validView(next)) {
					this.resync();
					return;
				}
				const view = next as View;
				this.state.view = view;
				this.state.seq = frame.seq as number;
				this.state.retired = frame.retired === true;
				this.state.cached = false;
				if (this.transcript.merge(view.entries, view.before)) {
					this.prune();
					this.persist();
				}
				break;
			}
			case "entries":
				read?.resolve({
					items: frame.items as Entry[],
					...(typeof frame.next === "string" ? { next: frame.next } : {}),
				});
				return;
			case "receipt": {
				if (
					frame.session !== this.session ||
					this.store === null ||
					this.requests.get(frame.request_id as string)?.source.state === "uncertain"
				)
					return;
				const receipt = frame as Receipt;
				const old = Object.hasOwn(this.receipts, receipt.request_id)
					? this.receipts[receipt.request_id]
					: undefined;
				if (
					old &&
					(old.kind !== receipt.kind ||
						(terminal(old.status) && receipt.status !== old.status) ||
						(old.status === "placed" && receipt.status === "queued"))
				) {
					this.state.error = { type: "error", code: "invalid" };
					break;
				}
				const clean = { ...receipt };
				delete clean.id;
				Object.defineProperty(this.receipts, receipt.request_id, {
					value: clean,
					enumerable: true,
					writable: true,
					configurable: true,
				});
				const tracked = this.requests.get(receipt.request_id);
				if (tracked && terminal(receipt.status)) tracked.settled = true;
				this.prune();
				this.persist();
				break;
			}
			case "ended":
				if (frame.attachment !== this.state.attachment) return;
				this.state.attachment = null;
				this.state.seq = 0;
				if (frame.reason === "denied") {
					void this.purge();
					break;
				}
				if (frame.reason === "failed" && this.channel) {
					this.attach(); // Receipt queries also wait for the validated store in attached.
				}
				break;
			case "detached":
				if (frame.attachment === this.state.attachment) {
					this.state.attachment = null;
					this.state.seq = 0;
				}
				break;
			case "error": {
				const ours = requestId !== undefined || read !== undefined || frame.id === this.attachId;
				if (!ours) break;
				if (frame.id === this.attachId) this.attachId = undefined;
				this.state.error = frame;
				if (ours && purging(frame.code)) {
					void this.purge();
					break;
				}
				if (read) {
					read.reject(new ReadError(String(frame.code)));
					break;
				}
				if (requestId && definitive(frame.code) && this.requests.delete(requestId)) this.persist();
				break;
			}
		}
		this.publish();
	}
	private dropTranscript(): void {
		this.correlation.clear();
		for (const read of this.reads.values()) read.reject(new ReadError("store_changed"));
		this.reads.clear();
		this.transcript = new Transcript();
		this.earlierScan = undefined;
		for (const id of Object.keys(this.receipts)) if (!this.requests.has(id)) delete this.receipts[id];
	}
}
