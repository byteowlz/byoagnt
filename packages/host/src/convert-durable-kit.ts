// Converting a Durable Kit store in place, the way an application does it once: a consistent
// backup beside the store first (SQLite VACUUM INTO plus Durable Kit's catalog and request files), then
// importDurableKitStore, then a receipt file. The import adds byoagnt documents to `session.sqlite`, which is why the
// backup comes first; Durable Kit's JSON files stay as they were. An application refuses to open a Durable Kit store
// without the receipt (`requireConverted`), so it never starts an empty catalog over old conversations.
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openStorage } from "./host";
import { type DurableKitImport, importDurableKitStore } from "./import-durable-kit";
import { acquireOwner } from "./owner";

/** The receipt a converted store carries. */
export const CONVERSION_RECEIPT = "converted-to-byoagnt.json";
export type DurableKitConversion = DurableKitImport & {
	store: string;
	backup: string;
	backedUp: number;
	ms: number;
	at: string;
};

/**
 * Converts the Durable Kit store in `dir` (`session.sqlite` + `conversations.json`) whose root Session is `session`.
 * Refuses (OwnerConflict) while a host owns it, before writing anything; refuses a second conversion.
 */
export async function convertDurableKitStore(o: {
	dir: string;
	session: string;
	backup?: string;
}): Promise<DurableKitConversion> {
	const dir = resolve(o.dir);
	const sqlite = join(dir, "session.sqlite");
	if (!existsSync(sqlite) || !existsSync(join(dir, "conversations.json")))
		throw new Error(`${dir} is not a Durable Kit store`);
	acquireOwner(dir)();
	const backup = resolve(o.backup ?? `${dir}.kit-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`);
	if (existsSync(backup)) throw new Error(`backup ${backup} exists`);
	mkdirSync(backup, { recursive: true, mode: 0o700 });
	// VACUUM INTO never writes its source. Read-write open: a read-only open of a WAL database whose owner has closed
	// cannot create the shared-memory file (SQLITE_CANTOPEN).
	const db = new Database(sqlite, { readwrite: true, create: false });
	try {
		db.run("VACUUM INTO ?", [join(backup, "session.sqlite")]);
	} finally {
		db.close();
	}
	const kitFiles = readdirSync(dir).filter((f) => f === "conversations.json" || /^requests.*\.json$/.test(f));
	for (const f of kitFiles) copyFileSync(join(dir, f), join(backup, f));
	const t0 = performance.now();
	const result = await importDurableKitStore({
		dir,
		storage: () => openStorage({ sqlite }),
		session: o.session,
	});
	const receipt: DurableKitConversion = {
		store: dir,
		backup,
		backedUp: kitFiles.length + 1,
		...result,
		ms: Math.round(performance.now() - t0),
		at: new Date().toISOString(),
	};
	writeFileSync(join(dir, CONVERSION_RECEIPT), JSON.stringify(receipt, null, 1), { mode: 0o600 });
	return receipt;
}

/** Throws when `dir` holds a Durable Kit catalog without a conversion receipt. */
export function requireConverted(dir: string, how = "convert it first (convertDurableKitStore)"): void {
	if (existsSync(join(dir, "conversations.json")) && !existsSync(join(dir, CONVERSION_RECEIPT)))
		throw new Error(`${dir} is a Durable Kit store that was not converted: ${how}`);
}
