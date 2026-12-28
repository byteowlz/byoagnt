export type Frame = { type: string; [key: string]: unknown };
export interface Entry {
	id: number;
	conversationId: number;
	kind: string;
	[key: string]: unknown;
}
export interface View {
	conversation: { id: number; [key: string]: unknown };
	entries: Entry[];
	before?: number;
	docs: Record<string, Record<string, unknown>>;
}
export interface Receipt extends Frame {
	type: "receipt";
	session: string;
	request_id: string;
	kind: string;
	status: "queued" | "placed" | "done" | "unanswered";
}
export interface OrderedChannel {
	send(frame: Frame): void;
	subscribe(receive: (frame: unknown) => void, closed: () => void): () => void;
}
export interface Window {
	min?: number;
	max?: number;
	from?: number;
}
