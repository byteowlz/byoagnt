import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Harness, type SubmissionId } from "@earendil-works/pi-durable";
export type RequestRecord = {
	requestId: string;
	fingerprint: string;
	kind: string;
	submission: number | null;
	abortDone: boolean;
};
/** `store` is created once with the storage and persisted in it, so it changes only when the storage is replaced. */
export const Requests = defineDoc<{
	session: string;
	store?: string;
	records: Record<string, RequestRecord>;
}>({
	kind: "byoagnt.requests",
	version: 1,
	scope: "session",
	initial: () => ({ session: "", records: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 100,
});
type LedgerValue = { session: string; store?: string; records: Record<string, RequestRecord> };
/** The ledger of a Session that is not the store's root: kept with its own conversation (ADR 0002). */
export const ConversationRequests = defineDoc<LedgerValue>({
	kind: "byoagnt.conversation-requests",
	version: 1,
	scope: "conversation",
	// Idempotency records never rewind with the conversation (a rewound conversation must not accept a
	// reused request id with other content), and a fork is another Session with an empty ledger.
	history: "latest",
	fork: "initial",
	initial: () => ({ session: "", records: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 100,
});
type Tx = Parameters<Parameters<Harness["commit"]>[0]>[0];
/** Where one Session's request records live: read committed, or edit inside a commit. */
export interface Ledger {
	read(harness: Harness, context: Context): Promise<LedgerValue | undefined>;
	edit(tx: Tx): Promise<LedgerValue>;
}
/** The root Session's storage-wide ledger (single-Session stores keep using it unchanged). */
export const rootLedger: Ledger = {
	read: (harness, context) => harness.snapshot(Requests, context) as Promise<LedgerValue | undefined>,
	edit: (tx) => tx.doc(Requests) as Promise<LedgerValue>,
};
export const conversationLedger = (id: ConversationId): Ledger => ({
	read: (harness, context) =>
		harness.snapshot(ConversationRequests, id, context) as Promise<LedgerValue | undefined>,
	edit: (tx) => tx.doc(ConversationRequests, id) as Promise<LedgerValue>,
});
export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
			.join(",")}}`;
	return JSON.stringify(value);
}
export const fingerprint = (value: unknown): string =>
	createHash("sha256").update(canonical(value)).digest("hex");
export const submissionId = (record: RequestRecord): SubmissionId => record.submission as SubmissionId;
