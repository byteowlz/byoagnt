import type { TranscriptRecord } from "./transcript";
import type { Frame, Receipt } from "./types";

/** Which cache a client uses: one per host and Session. The record names its `store`. */
export interface CacheKey {
	host: string;
	session: string;
}
/** Local request provenance, never added to a wire frame. */
export type RequestSource =
	| { state: "unsent" }
	| { state: "store"; store: string }
	| { state: "uncertain"; store: string | null };
/**
 * What a client keeps of one Session between runs. A cache belongs to one host, Session and
 * `store`: a different attached store drops the transcript, not uncertain original operations.
 */
export interface CacheRecord {
	v: 1;
	/** Null until the first `attached` named one. */
	store: string | null;
	transcript: TranscriptRecord;
	/** Requests not yet settled or not yet shown as entries, without connection ids, as first sent. */
	requests: Frame[];
	/** Per-request store provenance; absent in legacy records, migrated conservatively. */
	sources?: Record<string, RequestSource>;
	/** The latest receipt of every request this client heard of. */
	receipts: Record<string, Receipt>;
}
/**
 * Pluggable cache. A cache holds the Session's private data: adapters should store it
 * encrypted at rest where the platform allows.
 */
export interface SessionCache {
	load(key: CacheKey): Promise<CacheRecord | undefined>;
	save(key: CacheKey, record: CacheRecord): Promise<void>;
	/** Purge: delete everything kept for this host and Session. */
	remove(key: CacheKey): Promise<void>;
}
const name = (key: CacheKey) => JSON.stringify([key.host, key.session]);
/** In-process cache; the default. Records are copied in and out so callers never share them. */
export class MemoryCache implements SessionCache {
	private records = new Map<string, CacheRecord>();
	async load(key: CacheKey): Promise<CacheRecord | undefined> {
		const record = this.records.get(name(key));
		return record && structuredClone(record);
	}
	async save(key: CacheKey, record: CacheRecord): Promise<void> {
		this.records.set(name(key), structuredClone(record));
	}
	async remove(key: CacheKey): Promise<void> {
		this.records.delete(name(key));
	}
	get size(): number {
		return this.records.size;
	}
}
