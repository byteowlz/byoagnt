// Pure projection from client state to what the chat page shows. No DOM, so it is tested
// directly against the contract's captured scenarios.
import type { Entry, Receipt, SessionState } from "@byoagnt/client";

export type Item =
	| { kind: "user"; key: string; text: string; status: string; pending?: boolean }
	| { kind: "queued"; key: string; text: string; mode: string }
	| { kind: "assistant"; key: string; text: string; streaming: boolean }
	| { kind: "tool"; key: string; name: string; input: string; status: string; output: string }
	| { kind: "note"; key: string; text: string; pending?: boolean }
	| { kind: "failure"; key: string; reason: string; detail: string }
	| { kind: "other"; key: string; label: string }
	/** Older entries may exist above: a row that loads them page by page. */
	| { kind: "earlier"; key: string; loading: boolean }
	/** Entries between `after` and `upTo` are missing: a row that fills them. */
	| { kind: "missing"; key: string; after: number; upTo: number; loading: boolean };

export interface ChatView {
	items: Item[];
	/** A run is working: `docs["pi.live"].run` is present. Never guessed from text or timing. */
	busy: boolean;
	attached: boolean;
	connected: boolean;
	/** The transcript shows the cache; the live view has not arrived yet. */
	cached: boolean;
	entryCount: number;
	seq: number;
	error: string | null;
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Text of a model message's content, either a plain string or text blocks. */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	return list(content)
		.map((block) => (obj(block).type === "text" ? str(obj(block).text) : ""))
		.join("");
}

/** Upstream wraps harness-side tool errors in <harness> tags; show the sentence only. */
const cleanOutput = (text: string) => text.replace(/<\/?harness>/g, "").trim();
const resultStatus = (result: Obj) => {
	if (result.isError !== true) return "done";
	return /\baborted\b/i.test(textOf(result.content)) ? "stopped" : "failed";
};

const firstMessage = (entry: Entry): Obj => obj(list(entry.model)[0]);

const statusText = (receipt: Receipt | undefined): string => {
	if (receipt === undefined) return "";
	if (receipt.status === "unanswered") return `stopped: ${str(receipt.reason) || "unanswered"}`;
	if (receipt.status === "done") return "answered";
	return receipt.status === "placed" ? "working" : "queued";
};

const errorText: Record<string, string> = {
	busy: "The agent is working. Send it as a steer or a follow-up.",
	idle: "Nothing is running to steer. Send it as a message instead.",
	too_large: "That message is too long.",
	request_conflict: "That request was already sent with different content.",
	unavailable: "The host cannot serve this Session right now. Try again.",
	denied: "This client may not do that.",
	invalid: "The host refused a malformed request.",
};

export function project(state: SessionState): ChatView {
	const view = state.view;
	const live = obj(view?.docs["pi.live"]);
	const busy = live.run !== undefined;
	const receiptByEntry = new Map<number, Receipt>();
	for (const receipt of Object.values(state.receipts)) {
		if (typeof receipt.entry === "number") receiptByEntry.set(receipt.entry, receipt);
	}
	const results = new Map<string, Obj>();
	for (const entry of state.entries) {
		if (entry.kind !== "pi.tool-result") continue;
		const message = firstMessage(entry);
		results.set(str(message.toolCallId), message);
	}
	const liveTools = new Map<string, Obj>();
	for (const slot of list(live.tools)) liveTools.set(str(obj(slot).callId), obj(slot));

	const items: Item[] = [],
		pending: Item[] = [];
	const inbox = list(obj(view?.docs["pi.inbox"]).items).map(obj);
	for (const row of state.items) {
		if (row.kind === "earlier") {
			items.push({ kind: "earlier", key: "earlier", loading: state.loading.earlier });
			continue;
		}
		if (row.kind === "gap") {
			items.push({
				kind: "missing",
				key: `gap${row.after}`,
				after: row.after,
				upTo: row.upTo,
				loading: state.loading.gaps > 0,
			});
			continue;
		}
		if (row.kind === "pending") {
			const request = row.request;
			const key = `p${row.request_id}`;
			if (request.type === "write") {
				const entry = obj(request.entry);
				pending.push({ kind: "note", key, text: str(obj(entry.data).text), pending: true });
				continue;
			}
			const input = obj(request.input);
			const text = str(input.text);
			const status = row.receipt?.status;
			// A queued input shows once: as the inbox item every tab sees, or here until the inbox has it.
			if (status === "queued" && inbox.some((q) => textOf(q.content) === text)) continue;
			pending.push({
				kind: "user",
				key,
				text,
				pending: true,
				status:
					status === undefined
						? state.connected
							? "sending"
							: "waiting to send"
						: status === "queued"
							? `queued as ${str(input.kind).replace("_", "-")}`
							: statusText(row.receipt),
			});
			continue;
		}
		const entry = row.entry;
		const key = `e${entry.id}`;
		const message = firstMessage(entry);
		switch (entry.kind) {
			case "pi.user":
				items.push({
					kind: "user",
					key,
					text: textOf(message.content),
					status: statusText(receiptByEntry.get(entry.id)),
				});
				break;
			case "pi.assistant":
				for (const [index, block] of list(message.content).entries()) {
					const b = obj(block);
					if (b.type === "text" && str(b.text).trim() !== "")
						items.push({ kind: "assistant", key: `${key}.${index}`, text: str(b.text), streaming: false });
					if (b.type === "toolCall") {
						const id = str(b.id);
						const result = results.get(id);
						const slot = liveTools.get(id);
						items.push({
							kind: "tool",
							key: `${key}.${index}`,
							name: str(b.name),
							input: JSON.stringify(b.arguments ?? {}),
							status: result ? resultStatus(result) : str(slot?.status) || "stopped",
							output: result ? cleanOutput(textOf(result.content)) : str(slot?.output),
						});
					}
				}
				break;
			case "pi.tool-result":
			case "pi.system":
				break;
			case "oqto.ui": {
				// A generative UI part: this page shows its required plain-text fallback.
				const data = obj(entry.data);
				const fallback = str(obj(data.part).fallback);
				const state = str(data.state);
				items.push({
					kind: "note",
					key,
					text: state === "shown" ? fallback : `${fallback}\n(${state})`,
				});
				break;
			}
			case "app.note":
				items.push({
					kind: "note",
					key,
					text: str(obj(entry.data).text) || JSON.stringify(entry.data ?? null),
				});
				break;
			default:
				items.push({ kind: "other", key, label: entry.kind });
		}
	}
	const streamed = textOf(obj(obj(live.generation).message).content);
	if (busy && streamed !== "")
		items.push({ kind: "assistant", key: "live", text: streamed, streaming: true });
	for (const q of inbox) {
		items.push({
			kind: "queued",
			key: `q${String(q.id)}`,
			text: textOf(q.content),
			mode: str(q.mode).replace("_", "-") || "follow-up",
		});
	}
	const failure = obj(live.runFailure);
	if (!busy && typeof failure.reason === "string")
		items.push({ kind: "failure", key: "failure", reason: failure.reason, detail: str(failure.detail) });
	// Sent from this tab and not yet in the transcript: shown last, where they will land.
	items.push(...pending);

	const code = state.error ? str(state.error.code) : "";
	return {
		items,
		busy,
		attached: state.attachment !== null,
		connected: state.connected,
		cached: state.cached,
		entryCount: state.entries.length,
		seq: state.seq,
		error: code ? (errorText[code] ?? `The host answered ${code}.`) : null,
	};
}
