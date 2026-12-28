import type { CacheKey, CacheRecord, SessionCache } from "./cache";

export interface IndexedDbCacheOptions {
	/** Database name; default "byoagnt-cache". */
	name?: string;
	/** IndexedDB factory; default the global `indexedDB`. */
	factory?: IDBFactory;
	/**
	 * Encrypt records with AES-GCM under a non-extractable key kept in the same database
	 * (default true when WebCrypto is available). This keeps copied storage files unreadable
	 * without the browser profile; it does not protect against code running in the origin.
	 */
	encrypt?: boolean;
}
const RECORDS = "records",
	KEYS = "keys";
const done = <T>(request: IDBRequest<T>) =>
	new Promise<T>((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
const committed = (tx: IDBTransaction) =>
	new Promise<void>((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
		tx.onabort = () => reject(tx.error);
	});
interface Sealed {
	iv: Uint8Array;
	data: ArrayBuffer;
}
/** Browser cache adapter over IndexedDB. One record per host and Session. */
export class IndexedDbCache implements SessionCache {
	private db: Promise<IDBDatabase> | undefined;
	private key: Promise<CryptoKey | undefined> | undefined;
	private readonly name: string;
	private readonly factory: IDBFactory;
	private readonly encrypt: boolean;
	constructor(options: IndexedDbCacheOptions = {}) {
		this.name = options.name ?? "byoagnt-cache";
		const factory = options.factory ?? globalThis.indexedDB;
		if (!factory) throw new Error("IndexedDB is not available");
		this.factory = factory;
		this.encrypt = options.encrypt ?? globalThis.crypto?.subtle !== undefined;
	}
	private open(): Promise<IDBDatabase> {
		this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
			const request = this.factory.open(this.name, 1);
			request.onupgradeneeded = () => {
				request.result.createObjectStore(RECORDS);
				request.result.createObjectStore(KEYS);
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		return this.db;
	}
	private cryptoKey(): Promise<CryptoKey | undefined> {
		if (!this.encrypt) return Promise.resolve(undefined);
		this.key ??= (async () => {
			const db = await this.open();
			const existing = (await done(db.transaction(KEYS).objectStore(KEYS).get("record-key"))) as
				| CryptoKey
				| undefined;
			if (existing) return existing;
			const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
				"encrypt",
				"decrypt",
			]);
			const tx = db.transaction(KEYS, "readwrite");
			// add, not put: a second tab that raced us keeps the key it stored first.
			tx.objectStore(KEYS).add(key, "record-key");
			try {
				await committed(tx);
				return key;
			} catch {
				return (await done(db.transaction(KEYS).objectStore(KEYS).get("record-key"))) as CryptoKey;
			}
		})();
		return this.key;
	}
	private static id(key: CacheKey): string {
		return JSON.stringify([key.host, key.session]);
	}
	async load(key: CacheKey): Promise<CacheRecord | undefined> {
		const db = await this.open();
		const stored = (await done(db.transaction(RECORDS).objectStore(RECORDS).get(IndexedDbCache.id(key)))) as
			| Sealed
			| CacheRecord
			| undefined;
		if (stored === undefined) return undefined;
		if (!("iv" in stored)) return stored;
		const crypto = await this.cryptoKey();
		if (!crypto) return undefined;
		try {
			const plain = await globalThis.crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: stored.iv as BufferSource },
				crypto,
				stored.data,
			);
			return JSON.parse(new TextDecoder().decode(plain)) as CacheRecord;
		} catch {
			// A record sealed under a lost key is unreadable: treat it as absent.
			return undefined;
		}
	}
	async save(key: CacheKey, record: CacheRecord): Promise<void> {
		const crypto = await this.cryptoKey();
		let value: Sealed | CacheRecord = record;
		if (crypto) {
			const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
			const data = await globalThis.crypto.subtle.encrypt(
				{ name: "AES-GCM", iv },
				crypto,
				new TextEncoder().encode(JSON.stringify(record)),
			);
			value = { iv, data };
		}
		const db = await this.open();
		const tx = db.transaction(RECORDS, "readwrite");
		tx.objectStore(RECORDS).put(value, IndexedDbCache.id(key));
		await committed(tx);
	}
	async remove(key: CacheKey): Promise<void> {
		const db = await this.open();
		const tx = db.transaction(RECORDS, "readwrite");
		tx.objectStore(RECORDS).delete(IndexedDbCache.id(key));
		await committed(tx);
	}
	close(): void {
		void this.db?.then((db) => db.close());
		this.db = undefined;
		this.key = undefined;
	}
}
