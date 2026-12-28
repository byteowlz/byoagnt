// One-time import of a Durable Kit store into byoagnt (its predecessor). Durable Kit kept its Session catalog
// (`conversations.json`) and request ledgers (`requests.json`, `requests-<session>.json`) beside the Pi Durable
// storage; byoagnt keeps both inside it. The conversations themselves are already in the storage and are not touched.
//
// - Reads the Durable Kit files and never changes them.
// - Takes the store's owner lock, so it refuses while a Durable Kit host (same lock format) still owns the store.
// - Writes the catalog and every ledger in one commit; refuses when the storage already has a byoagnt catalog.
// - Never resumes the harness: no scheduled work runs during the import.
//
// A Durable Kit request digest is kept as the record's fingerprint. Kit digested `JSON.stringify([kind, payload])`
// while byoagnt digests canonical JSON; they match for prompts and follow-ups (string payloads) but can differ for
// writes whose data objects have keys out of order, so reusing such an old request id with identical content may be
// answered `request_conflict`. Old request ids are not reused in practice; receipts for them are answered as before.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { type ConversationId, createRegistry, Harness, type Storage } from "@earendil-works/pi-durable";
import { Catalog, type CatalogEntry } from "./catalog";
import { ConversationRequests, fingerprint, type RequestRecord, Requests } from "./ledger";
import { acquireOwner } from "./owner";

const ctx = BACKGROUND_CONTEXT;

type KitCatalog = {
	active: string;
	conversations: Array<{ session: string; conversationId: number; created: string; profile?: string }>;
};
type KitRecord = {
	digest: string;
	kind: string;
	submissionId?: number | null;
	receipt?: { status?: string };
};

export type DurableKitImport = {
	sessions: number;
	active: string;
	ledgers: number;
	records: number;
	/** Catalog entries not imported, with the reason (for example a conversation missing from the storage). */
	skipped: { session: string; reason: string }[];
};

export async function importDurableKitStore(o: {
	/** The Durable Kit store directory (conversations.json, requests*.json). */
	dir: string;
	/**
	 * Opens the store's Pi Durable storage (for Durable Kit: SQLite at `<dir>/session.sqlite`). The import opens it
	 * and closes it again (closing the harness closes its storage); open a fresh one for the AgentStore afterwards.
	 */
	storage: () => Promise<Storage>;
	/** Public id of the root Session (Durable Kit's `openHost({ session })`). */
	session: string;
	/** Directory whose owner lock to take; default `dir`. */
	lock?: string;
}): Promise<DurableKitImport> {
	const release = acquireOwner(o.lock ?? o.dir);
	try {
		const kit = JSON.parse(readFileSync(join(o.dir, "conversations.json"), "utf8")) as KitCatalog;
		if (!Array.isArray(kit.conversations) || typeof kit.active !== "string")
			throw new Error("conversations.json is not a Durable Kit catalog");
		const rootEntry = kit.conversations.find((e) => e.session === o.session);
		if (!rootEntry) throw new Error(`root Session ${o.session} is not in conversations.json`);
		const harness = await Harness.open(
			await o.storage(),
			{ models: createModels(), registry: createRegistry() },
			ctx,
		);
		try {
			if ((await harness.snapshot(Catalog, ctx))?.sessions.length)
				throw new Error("the storage already has a byoagnt catalog; nothing imported");
			const root = await harness.root(ctx);
			if ((root.id as unknown as number) !== rootEntry.conversationId)
				throw new Error(
					`root conversation is ${root.id}, but conversations.json names ${rootEntry.conversationId} for ${o.session}`,
				);
			const sessions: CatalogEntry[] = [];
			const skipped: DurableKitImport["skipped"] = [];
			for (const e of kit.conversations) {
				if (!(await harness.conversation(e.conversationId as unknown as ConversationId, ctx))) {
					skipped.push({ session: e.session, reason: `conversation ${e.conversationId} not in the storage` });
					continue;
				}
				sessions.push({
					session: e.session,
					conversation: e.conversationId,
					profile: e.profile ?? null,
					created: e.created,
				});
			}
			const ledgers = new Map<string, Record<string, RequestRecord>>();
			let records = 0;
			for (const s of sessions) {
				const file = join(o.dir, s.session === o.session ? "requests.json" : `requests-${s.session}.json`);
				if (!existsSync(file)) continue;
				const out: Record<string, RequestRecord> = {};
				for (const [requestId, r] of Object.entries(
					JSON.parse(readFileSync(file, "utf8")) as Record<string, KitRecord>,
				)) {
					if (typeof r?.digest !== "string" || typeof r.kind !== "string")
						throw new Error(`${file}: record ${requestId} is not a Durable Kit record`);
					out[fingerprint(requestId)] = {
						requestId,
						fingerprint: r.digest,
						kind: r.kind,
						submission: typeof r.submissionId === "number" ? r.submissionId : null,
						abortDone: r.kind === "abort" && r.receipt?.status === "done",
					};
					records++;
				}
				ledgers.set(s.session, out);
			}
			const marker = `st_${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex")}`;
			const active = sessions.some((s) => s.session === kit.active) ? kit.active : o.session;
			await harness.commit(async (tx) => {
				const catalog = await tx.doc(Catalog);
				catalog.sessions = sessions;
				catalog.active = active;
				const rootLedger = await tx.doc(Requests);
				rootLedger.session = o.session;
				rootLedger.store = marker;
				Object.assign(rootLedger.records, ledgers.get(o.session) ?? {});
				for (const s of sessions) {
					if (s.session === o.session || !ledgers.has(s.session)) continue;
					const ledger = await tx.doc(ConversationRequests, s.conversation as unknown as ConversationId);
					ledger.session = s.session;
					ledger.store = marker;
					Object.assign(ledger.records, ledgers.get(s.session));
				}
			}, ctx);
			return { sessions: sessions.length, active, ledgers: ledgers.size, records, skipped };
		} finally {
			await harness.close(ctx);
		}
	} finally {
		release();
	}
}
