import { type Frame, validFrame } from "../../client/src/index";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type Conversation,
	ConversationBusy,
	ConversationIdle,
	createRegistry,
	defineExtension,
	type EntryId,
	type Extension,
	Harness,
	type HarnessOptions,
	type Cursor,
	type ModelRef,
	type Storage,
	type SubmissionDraft,
	type SubmissionRecord,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { acquireOwner } from "./owner";
import { fingerprint, type Ledger, type RequestRecord, rootLedger, submissionId } from "./ledger";

const ctx = BACKGROUND_CONTEXT;
/** Where a host or store keeps its conversations. */
export type StorageSpec = Storage | string | { sqlite: string };
/** Opens a StorageSpec; a given Storage is used as is. */
export async function openStorage(spec: StorageSpec): Promise<Storage> {
	if (typeof spec === "string") return openNodeJsonlStorage(spec, ctx, { fsync: true });
	if ("sqlite" in spec && typeof spec.sqlite === "string") return openNodeSqliteStorage(spec.sqlite);
	return spec as Storage;
}
export interface Persona {
	name: string;
	prompt: string;
	model: ModelRef;
}
export interface ToolPack {
	name: string;
	/** Owner declaration only. The kit neither evaluates nor grants these permissions. */
	permissions: readonly string[];
	tools: readonly ToolRegistration[];
	/**
	 * A ready-made extension to install as is (for example Pi Durable's code mode, whose prompt section and hidden
	 * model tools a plain tool list would lose). Its name must be the pack's name; `tools` is then ignored.
	 */
	extension?: Extension;
	/**
	 * Text the conversation's system prompt gets while this pack is selected (when to use which tool). It becomes a
	 * prompt section of the pack's extension, so characters without the pack never see it. Not with `extension`.
	 */
	prompt?: string;
	setup?: () => void | Promise<void>;
	teardown?: () => void | Promise<void>;
}
/** The extension a pack installs: its own, or one made from its tools. */
export function packExtension(pack: ToolPack): Extension {
	if (!pack.extension)
		return defineExtension({
			name: pack.name,
			tools: pack.tools,
			...(pack.prompt ? { sections: [{ key: pack.name, render: () => pack.prompt }] } : {}),
		});
	if (pack.prompt !== undefined) throw new Error(`Tool pack ${pack.name} has both an extension and a prompt`);
	if (pack.extension.name !== pack.name)
		throw new Error(`Tool pack ${pack.name} carries extension ${pack.extension.name}`);
	return pack.extension;
}
export interface HostOptions {
	session: string;
	persona: Persona;
	models: Models;
	tools?: readonly ToolPack[];
	/**
	 * A Pi Durable storage; a directory (JSONL, fsync on); or `{ sqlite }`, one SQLite file (the layout Durable Kit
	 * stores use: `<store>/session.sqlite`).
	 */
	storage: StorageSpec;
	/**
	 * Directory whose owner lock this host takes (one process per store). Default: the storage directory when
	 * `storage` is a path; give it when passing a Storage object that lives in a directory you own.
	 */
	lock?: string;
	settings?: HarnessOptions["settings"];
	now?: () => number;
	maxAttachments?: number;
}
export interface Connection {
	/**
	 * One request in, its reply out (also emitted in order with pushed frames). `bytes` is the
	 * request's encoded size when the binding knows it. A request without a usable id, or reusing
	 * an id already used on this connection, cannot be answered unambiguously: the connection
	 * closes through `onClose`, its attachments end silently and the promise rejects.
	 */
	request(frame: unknown, bytes?: number): Promise<Frame>;
	close(): void;
}
/** Why a connection was closed instead of answered. */
export type CloseReason = "malformed" | "duplicate_id";
/**
 * Thrown for a request that is not a JSON object, has no valid id or reuses an id already used
 * on the connection; the connection is closed.
 */
export class MalformedRequest extends Error {
	constructor(readonly reason: CloseReason = "malformed") {
		super(reason === "duplicate_id" ? "Request reusing an id" : "Request without a usable id");
	}
}
export const limits = {
	request: 262144,
	text: 32768,
	data: 65536,
	frame: 8388608,
	readDefault: 50,
	readMax: 200,
	cursor: 4096,
};
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CLIENT_TYPES = ["attach", "detach", "submit", "write", "abort", "receipt_query", "read_entries"];
const bytes = (value: unknown) =>
	Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const error = (id: string, code: string): Frame => ({ type: "error", id, code });
const final = (receipt: Frame) => receipt.status === "done" || receipt.status === "unanswered";
const strip = (receipt: Frame): Frame => {
	const clean = { ...receipt };
	delete clean.id;
	return clean;
};
/** "Same content" per content_equality: canonical JSON of [kind, payload]. */
export function requestContent(frame: Frame): unknown {
	if (frame.type === "submit") {
		const input = frame.input as { kind: string; text: string };
		return [input.kind, input.text];
	}
	return frame.type === "write" ? ["write", frame.entry] : ["abort", null];
}
type Bounds = [number | null, number | null, string];
/** Cursors are opaque base64url: the upstream scan position bound to the read's bounds and order. */
const encodeCursor = (bounds: Bounds, cursor: unknown) =>
	Buffer.from(JSON.stringify({ q: bounds, c: cursor })).toString("base64url");
function decodeCursor(text: string, bounds: Bounds): Cursor | undefined {
	try {
		const value = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as { q?: unknown; c?: unknown };
		if (JSON.stringify(value.q) !== JSON.stringify(bounds)) return undefined;
		const c = value.c;
		return c !== null && typeof c === "object" && !Array.isArray(c) ? (c as Cursor) : undefined;
	} catch {
		return undefined;
	}
}
export class AgentHost {
	private connections = new Set<HostConnection>();
	private tail: Promise<unknown> = Promise.resolve();
	private stopped = false;
	private closePromise: Promise<void> | undefined;
	private stopCommits: () => void = () => {};
	/** Last receipt of every unsettled request of the Session; changes are pushed. */
	private tracked = new Map<string, Frame>();
	private refreshTail: Promise<void> = Promise.resolve();
	/** Releases this process's ownership of the store (set by `open()`). */
	private releaseOwner: () => void = () => {};
	/** @internal Use `AgentHost.open()` or `AgentStore`. */
	constructor(
		readonly options: HostOptions,
		readonly harness: Harness,
		readonly conversation: Conversation,
		/** Names the storage; the cache key clients pair with host and Session. */
		readonly store: string,
		/** This host's public Session id. */
		readonly session: string = options.session,
		/** Where this Session's request records live. */
		private readonly ledger: Ledger = rootLedger,
		/** A host opened by `open()` owns the harness and the tool packs; a store's Sessions do not. */
		private readonly owns = true,
	) {}
	static async open(options: HostOptions): Promise<AgentHost> {
		const lockDir = options.lock ?? (typeof options.storage === "string" ? options.storage : undefined);
		const release = lockDir ? acquireOwner(lockDir) : () => {};
		const registry = createRegistry();
		const started: ToolPack[] = [];
		let harness: Harness | undefined;
		try {
			for (const pack of options.tools ?? []) {
				await pack.setup?.();
				started.push(pack);
				registry.install(packExtension(pack));
			}
			const storage = await openStorage(options.storage);
			harness = await Harness.open(
				storage,
				{
					models: options.models,
					registry,
					...(options.settings ? { settings: options.settings } : {}),
					...(options.now ? { now: options.now } : {}),
				},
				ctx,
			);
			const conversation = await harness.root(ctx, {
				agent: { model: options.persona.model, instructions: options.persona.prompt },
			});
			const store = await AgentHost.claim(harness, rootLedger, options.session);
			const host = await AgentHost.start(
				options,
				harness,
				conversation,
				store,
				options.session,
				rootLedger,
				true,
			);
			host.releaseOwner = release;
			harness.resume();
			return host;
		} catch (cause) {
			await harness?.close(ctx);
			for (const pack of started.reverse()) await pack.teardown?.();
			release();
			throw cause;
		}
	}
	/**
	 * Bind `ledger` to `session` and return the store marker (created once with the storage).
	 * A ledger already bound to another Session refuses: the storage belongs to that Session.
	 * @internal
	 */
	static async claim(harness: Harness, ledger: Ledger, session: string, store?: string): Promise<string> {
		const saved = await ledger.read(harness, ctx);
		if (saved?.session && saved.session !== session)
			throw new Error("Storage belongs to another public Session");
		const marker =
			store ??
			saved?.store ??
			`st_${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex")}`;
		await harness.commit(async (tx) => {
			const draft = await ledger.edit(tx);
			draft.session = session;
			draft.store = marker;
		}, ctx);
		return marker;
	}
	/** Recover a Session's unsettled work and start observing commits. @internal */
	static async start(
		options: HostOptions,
		harness: Harness,
		conversation: Conversation,
		store: string,
		session: string,
		ledger: Ledger,
		owns: boolean,
	): Promise<AgentHost> {
		const host = new AgentHost(options, harness, conversation, store, session, ledger, owns);
		const saved = await ledger.read(harness, ctx);
		// Recover abort intents before accepting any new host request or resuming ordinary work.
		for (const record of Object.values(saved?.records ?? {}))
			if (record.kind === "abort" && !record.abortDone) await host.finishAbort(record.requestId);
		// Records survive restarts: keep pushing changes of requests that were still unsettled.
		for (const record of Object.values(saved?.records ?? {})) {
			const receipt = await host.receipt(record.requestId);
			if (receipt && !final(receipt)) host.tracked.set(record.requestId, receipt);
		}
		host.stopCommits = harness.observeCommits({
			advance() {
				queueMicrotask(() => {
					void host.refresh().catch(() => host.fail());
				});
			},
			end() {
				host.fail();
			},
		}).detach;
		return host;
	}
	/**
	 * `onClose` closes the transport; the host calls it for a request without a usable id or
	 * with a reused one.
	 */
	connect(emit: (frame: Frame) => void, onClose: (reason: CloseReason) => void = () => {}): Connection {
		if (this.stopped) throw new Error("Host closed");
		const connection = new HostConnection(this, emit, onClose);
		this.connections.add(connection);
		return connection;
	}
	forget(connection: HostConnection): void {
		this.connections.delete(connection);
	}
	run<T>(fn: () => Promise<T>): Promise<T> {
		if (this.stopped) return Promise.reject(new Error("Host closed"));
		const next = this.tail.then(fn);
		this.tail = next.catch(() => {});
		return next;
	}
	private fail(): void {
		for (const c of this.connections) c.end(this.stopped ? "host_closed" : "failed");
	}
	close(): Promise<void> {
		this.closePromise ??= this.shutdown();
		return this.closePromise;
	}
	private async shutdown(): Promise<void> {
		this.stopped = true;
		await this.tail;
		await this.refreshTail;
		this.fail();
		this.stopCommits();
		if (!this.owns) return;
		try {
			await this.harness.close(ctx);
			for (const pack of [...(this.options.tools ?? [])].reverse()) await pack.teardown?.();
		} finally {
			this.releaseOwner();
		}
	}
	/**
	 * Push every changed receipt of an unsettled request to every connection attached to the
	 * Session, and to connections that asked about that request.
	 */
	refresh(): Promise<void> {
		this.refreshTail = this.refreshTail
			.then(async () => {
				for (const [id, old] of [...this.tracked]) {
					const next = await this.receipt(id);
					if (!next || JSON.stringify(next) === JSON.stringify(old)) continue;
					if (final(next)) this.tracked.delete(id);
					else this.tracked.set(id, next);
					this.broadcast(next);
				}
			})
			.catch(() => this.fail());
		return this.refreshTail;
	}
	private broadcast(receipt: Frame, except?: HostConnection): void {
		for (const c of this.connections)
			if (c !== except && c.follows(receipt.request_id as string)) c.pushReceipt(receipt);
	}
	/** A request's reply went out: track it if unsettled and tell the other attached connections. */
	replied(receipt: Frame, from: HostConnection, changed: boolean): void {
		const id = receipt.request_id as string;
		const clean = strip(receipt);
		if (!final(clean) && !this.tracked.has(id)) this.tracked.set(id, clean);
		if (changed) this.broadcast(clean, from);
		void this.refresh();
	}
	async record(id: string): Promise<RequestRecord | undefined> {
		const records = (await this.ledger.read(this.harness, ctx))?.records;
		return records && Object.hasOwn(records, fingerprint(id)) ? records[fingerprint(id)] : undefined;
	}
	async receipt(id: string): Promise<Frame | undefined> {
		const record = await this.record(id);
		if (!record) return undefined;
		if (record.kind === "abort")
			return record.abortDone
				? { type: "receipt", session: this.session, request_id: id, kind: "abort", status: "done" }
				: undefined;
		const submission = await this.harness.submission(submissionId(record), ctx);
		if (!submission) throw new Error("Missing durable submission");
		const status: SubmissionRecord = await submission.status(ctx);
		const receipt: Frame = {
			type: "receipt",
			session: this.session,
			request_id: id,
			kind: record.kind,
			status: status.status,
		};
		for (const key of ["entry", "answer", "reason", "detail"] as const)
			if (status[key] !== undefined) receipt[key] = plain(status[key]);
		return receipt;
	}
	private async finishAbort(id: string): Promise<void> {
		await this.conversation.abort(ctx);
		await this.harness.commit(async (tx) => {
			const record = (await this.ledger.edit(tx)).records[fingerprint(id)];
			if (record) record.abortDone = true;
		}, ctx);
	}
	/** Admit an effect. `fresh` tells whether this call created the record. */
	async effect(frame: Frame): Promise<{ reply: Frame; fresh: boolean }> {
		const id = frame.request_id as string;
		const kind = frame.type === "submit" ? (frame.input as { kind: string }).kind : frame.type;
		const digest = fingerprint(requestContent(frame));
		const previous = await this.record(id);
		const answer = async (fresh: boolean) => ({
			reply: { ...(await this.receipt(id)), id: frame.id } as Frame,
			fresh,
		});
		if (previous) {
			if (previous.fingerprint !== digest)
				return { reply: error(frame.id as string, "request_conflict"), fresh: false };
			return answer(false);
		}
		if (frame.type === "abort") {
			await this.harness.commit(async (tx) => {
				(await this.ledger.edit(tx)).records[fingerprint(id)] = {
					requestId: id,
					fingerprint: digest,
					kind,
					submission: null,
					abortDone: false,
				};
			}, ctx);
			await this.finishAbort(id);
			await this.refresh();
		} else {
			const input = frame.input as { kind: string; text: string };
			const draft: SubmissionDraft =
				frame.type === "write"
					? {
							type: "write",
							requestId: id,
							entry: frame.entry as Extract<SubmissionDraft, { type: "write" }>["entry"],
						}
					: {
							type: "input",
							requestId: id,
							content: input.text,
							...(input.kind === "prompt"
								? { whenBusy: "reject" as const }
								: input.kind === "steer"
									? { whenBusy: "steer" as const, whenIdle: "reject" as const }
									: {}),
						};
			try {
				await this.harness.commit(async (tx) => {
					const ledger = await this.ledger.edit(tx);
					const submission = await this.conversation.submit(tx, draft);
					ledger.records[fingerprint(id)] = {
						requestId: id,
						fingerprint: digest,
						kind,
						submission,
						abortDone: false,
					};
				}, ctx);
			} catch (cause) {
				if (cause instanceof ConversationBusy)
					return { reply: error(frame.id as string, "busy"), fresh: false };
				if (cause instanceof ConversationIdle)
					return { reply: error(frame.id as string, "idle"), fresh: false };
				throw cause;
			}
			this.harness.resume();
		}
		return answer(true);
	}
	/**
	 * Revision 2.2: a passive entry the host writes itself, for a tool or the persona; for
	 * example a generative UI part (`oqto.ui`), which clients may not write. It reaches clients
	 * through their views like any entry. It is not a client request: no ledger record and no
	 * receipt. Safe to call from a running tool; resolves once the entry is committed.
	 */
	async append(entry: { kind: string; data?: unknown }, requestId: string): Promise<void> {
		if (this.stopped) throw new Error("Host closed");
		if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(entry.kind) || entry.kind.startsWith("pi."))
			throw new Error("Invalid entry kind");
		if (bytes(entry.data ?? null) > limits.data) throw new Error("Entry data exceeds its limit");
		const draft = {
			type: "write" as const,
			requestId,
			entry: { kind: entry.kind, ...(entry.data === undefined ? {} : { data: plain(entry.data) }) },
		} as Extract<SubmissionDraft, { type: "write" }>;
		const submission = await this.conversation.submit(draft, ctx);
		await submission.wait(ctx);
	}
	/** One page of committed entries; the page shrinks until the reply fits the frame limit. */
	async readEntries(frame: Frame): Promise<Frame> {
		const id = frame.id as string;
		const min = frame.min as number | undefined,
			max = frame.max as number | undefined;
		const order = (frame.order as "ascending" | "descending" | undefined) ?? "descending";
		const limit = (frame.limit as number | undefined) ?? limits.readDefault;
		if (min !== undefined && max !== undefined && min > max) return error(id, "invalid");
		const bounds: Bounds = [min ?? null, max ?? null, order];
		let cursor: Cursor | undefined;
		if (frame.cursor !== undefined) {
			cursor = decodeCursor(frame.cursor as string, bounds);
			if (!cursor) return error(id, "invalid");
		}
		const query = {
			order,
			...(min === undefined ? {} : { minEntryId: min as EntryId }),
			...(max === undefined ? {} : { maxEntryId: max as EntryId }),
		};
		for (let take = limit; take >= 1; take = Math.floor(take / 2)) {
			let page: Awaited<ReturnType<Conversation["entries"]>>;
			try {
				page = await this.conversation.entries(query, take, cursor, ctx);
			} catch {
				return error(id, "invalid");
			}
			const reply: Frame = { type: "entries", id, session: this.session, items: plain(page.items) };
			if (page.next !== undefined) {
				const next = encodeCursor(bounds, page.next);
				if (bytes(next) > limits.cursor) throw new Error("Cursor exceeds its limit");
				reply.next = next;
			}
			if (bytes(reply) <= limits.frame) return reply;
		}
		return error(id, "too_large");
	}
}
interface Attachment {
	seq: number;
	detach: () => void;
	pending: Frame[] | null;
	/** The view's `before` as delivered: entries at or below it are committed and readable. */
	before: number;
}
class HostConnection implements Connection {
	private closed = false;
	private attachments = new Map<string, Attachment>();
	/** Request ids this connection made or asked about; it hears their receipt changes. */
	private asked = new Set<string>();
	private ids = new Set<string>();
	/** Entry ids delivered on this connection by view frames or entries replies. */
	private delivered = new Set<number>();
	/** Receipts waiting for the entries they name, in order. */
	private held: Frame[] = [];
	constructor(
		private host: AgentHost,
		private emit: (frame: Frame) => void,
		private onClose: (reason: CloseReason) => void,
	) {}
	private send(frame: Frame): void {
		if (this.closed) return;
		if (bytes(frame) > limits.frame) {
			this.end("failed");
			return;
		}
		this.emit(plain(frame));
		if (frame.type === "view")
			this.note(this.attachments.get(frame.attachment as string), frame.ops as unknown[][]);
		if (frame.type === "entries") for (const e of frame.items as { id: number }[]) this.delivered.add(e.id);
		if (frame.type === "view" || frame.type === "entries") this.flushReceipts();
	}
	/** Track which entries the view ops delivered, and the attachment's `before`. */
	private note(state: Attachment | undefined, ops: unknown[][]): void {
		const entries = (items: unknown) => {
			for (const e of Array.isArray(items) ? items : [])
				if (typeof (e as { id?: unknown })?.id === "number") this.delivered.add((e as { id: number }).id);
		};
		const before = (value: unknown) => {
			if (state) state.before = typeof value === "number" ? value : -1;
		};
		for (const op of ops) {
			const [verb, path, a, , items] = op as [string, unknown, unknown, unknown, unknown];
			if (verb === "r") {
				entries((path as { entries?: unknown })?.entries);
				before((path as { before?: unknown })?.before);
			} else if (Array.isArray(path) && path[0] === "entries") {
				if (verb === "p" && path.length === 1) entries(items);
				if (verb === "s" && path.length === 2) entries([a]);
			} else if (Array.isArray(path) && path.length === 1 && path[0] === "before") {
				if (verb === "s") before(a);
				if (verb === "d") before(undefined);
			}
		}
	}
	/**
	 * On an attached connection a receipt naming an entry goes out once that entry was delivered
	 * here, or once it is at or below the `before` of one of this connection's attachments.
	 */
	private deliverable(receipt: Frame): boolean {
		if (this.attachments.size === 0) return true;
		for (const field of ["entry", "answer"]) {
			const id = receipt[field];
			if (typeof id !== "number" || this.delivered.has(id)) continue;
			if (![...this.attachments.values()].some((a) => id <= a.before)) return false;
		}
		return true;
	}
	/** Receipts naming an entry wait until that entry was delivered on this connection. */
	private sendReceipt(receipt: Frame): void {
		this.held.push(receipt);
		this.flushReceipts();
	}
	private flushReceipts(): void {
		while (this.held.length > 0 && this.deliverable(this.held[0] as Frame))
			this.send(this.held.shift() as Frame);
	}
	follows(requestId: string): boolean {
		return !this.closed && (this.attachments.size > 0 || this.asked.has(requestId));
	}
	pushReceipt(receipt: Frame): void {
		this.sendReceipt(strip(receipt));
	}
	end(reason: string): void {
		for (const id of this.attachments.keys()) this.send({ type: "ended", attachment: id, reason });
		this.close();
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const a of this.attachments.values()) a.detach();
		this.attachments.clear();
		this.held = [];
		this.host.forget(this);
	}
	private dropAttachment(id: string): boolean {
		const state = this.attachments.get(id);
		if (!state) return false;
		this.attachments.delete(id);
		state.detach();
		this.flushReceipts();
		return true;
	}
	async request(raw: unknown, size?: number): Promise<Frame> {
		const frame = raw as Frame;
		const usable =
			frame !== null &&
			typeof frame === "object" &&
			!Array.isArray(frame) &&
			typeof frame.id === "string" &&
			ID.test(frame.id);
		if (!usable || this.ids.has(frame.id as string)) {
			// No reply could be matched unambiguously: close; attachments end silently.
			const reason: CloseReason = usable ? "duplicate_id" : "malformed";
			this.close();
			this.onClose(reason);
			throw new MalformedRequest(reason);
		}
		// Every id with a reply is used, whatever the reply; a later reuse closes the connection.
		this.ids.add(frame.id as string);
		return this.host.run(async () => {
			if (this.closed) throw new Error("Connection closed");
			let reply: Frame;
			try {
				reply = await this.dispatch(frame, size ?? bytes(frame));
			} catch {
				reply = error(frame.id as string, "unavailable");
			}
			if (reply.type === "receipt") {
				this.asked.add(reply.request_id as string);
				this.sendReceipt(reply);
			} else this.send(reply);
			if (reply.type === "attached") {
				const state = this.attachments.get(reply.attachment as string);
				if (state) {
					const pending = state.pending;
					state.pending = null;
					for (const value of pending ?? []) this.send(value);
				}
			}
			return reply;
		});
	}
	private async dispatch(frame: Frame, size: number): Promise<Frame> {
		const id = frame.id as string;
		if (size > limits.request) return error(id, "too_large");
		if (
			frame.type === "submit" &&
			typeof (frame.input as { text?: unknown } | undefined)?.text === "string" &&
			bytes((frame.input as { text: string }).text) > limits.text
		)
			return error(id, "too_large");
		if (
			frame.type === "write" &&
			bytes((frame.entry as { data?: unknown } | undefined)?.data ?? null) > limits.data
		)
			return error(id, "too_large");
		if (typeof frame.type !== "string" || !CLIENT_TYPES.includes(frame.type)) return error(id, "unsupported");
		if (!validFrame(frame, "client")) return error(id, "invalid");
		if (frame.type === "detach") {
			if (!this.dropAttachment(frame.attachment as string)) return error(id, "unknown_attachment");
			return { type: "detached", id, attachment: frame.attachment };
		}
		if (frame.type === "attach" && frame.v !== 0)
			return { ...error(id, "unsupported_version"), supported: [0] };
		if (frame.session !== this.host.session) return error(id, "unknown_session");
		if (frame.type === "attach") return this.attach(frame);
		if (frame.type === "read_entries") return this.host.readEntries(frame);
		if (frame.type === "receipt_query") {
			const receipt = await this.host.receipt(frame.request_id as string);
			if (receipt) this.asked.add(frame.request_id as string);
			return receipt ? { ...receipt, id } : error(id, "unknown_request");
		}
		// The requester follows its request from admission; a refusal (busy, idle, conflict) is no request of its.
		const requestId = frame.request_id as string,
			following = this.asked.has(requestId);
		this.asked.add(requestId);
		const { reply, fresh } = await this.host.effect(frame);
		if (reply.type !== "receipt" && !following) this.asked.delete(requestId);
		if (reply.type === "receipt") this.host.replied(reply, this, fresh);
		return reply;
	}
	private async attach(frame: Frame): Promise<Frame> {
		const id = frame.id as string;
		if (this.attachments.size >= (this.host.options.maxAttachments ?? 8)) return error(id, "too_large");
		const window = frame.window as { min?: number; max?: number; from?: number } | undefined;
		const min = window?.min ?? 50,
			max = window?.max ?? 2 * min;
		if (max < min) return error(id, "invalid");
		const attachment = `att_${crypto.randomUUID()}`;
		const state: Attachment = { seq: 0, detach: () => {}, pending: [], before: -1 };
		this.attachments.set(attachment, state);
		const view = (ops: unknown, retired = false) => {
			const frame: Frame = {
				type: "view",
				attachment,
				seq: ++state.seq,
				ops: plain(ops),
				...(retired ? { retired: true } : {}),
			};
			if (state.pending) state.pending.push(frame);
			else this.send(frame);
		};
		try {
			const observation = await this.host.harness.observeConversation(
				this.host.conversation.id,
				{
					advance: (call) => {
						if (call.kind === "value") view(call.ops, call.retired);
					},
					end: () => {
						if (this.attachments.delete(attachment)) {
							this.send({ type: "ended", attachment, reason: "failed" });
							this.flushReceipts();
						}
					},
				},
				ctx,
				{ min, max, ...(window?.from === undefined ? {} : { from: window.from as EntryId }) },
			);
			state.detach = observation.detach;
			// Seed must precede any deltas queued while attaching.
			const changes = state.pending ?? [];
			state.pending = [];
			state.seq = 0;
			view([["r", observation.value]]);
			for (const change of changes) {
				change.seq = ++state.seq;
				state.pending?.push(change);
			}
		} catch (cause) {
			this.attachments.delete(attachment);
			throw cause;
		}
		return {
			type: "attached",
			id,
			v: 0,
			attachment,
			session: frame.session,
			store: this.host.store,
			window: { min, max },
			upstream: { package: "@earendil-works/pi-durable", version: "1.5.2" },
			max_frame_bytes: limits.frame,
		};
	}
}
