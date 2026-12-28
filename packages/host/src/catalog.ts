// The store's catalog of Sessions (ADR 0002): which conversations are public Sessions, their character profile, and
// the active one. Storage-wide; shared by AgentStore and the Durable Kit importer.
import { defineDoc } from "@earendil-works/pi-durable";

/** `profile` null: the default character (JSON-native, stored as is). */
export type CatalogEntry = { session: string; conversation: number; profile: string | null; created: string };
export const Catalog = defineDoc<{ active: string; sessions: CatalogEntry[] }>({
	kind: "byoagnt.catalog",
	version: 1,
	scope: "session",
	initial: () => ({ active: "", sessions: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});
