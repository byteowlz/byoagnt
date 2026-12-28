// Rendering helpers for Pi Durable conversations: chat messages from a SessionState (shared by the web
// session layer and Durable Kit's client, which both needed them).
import type { Entry, View } from "./types";

/** What the helpers read: committed entries and the wire view (absent before the first view). */
export interface Rendered {
	readonly entries: readonly Entry[];
	readonly view?: View | null;
}

/** One user or assistant text; `final` is false for the streaming partial reply (entry -1). */
export interface Message {
	entry: number;
	role: "user" | "assistant";
	text: string;
	final: boolean;
}
const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content
					.filter((b) => (b as { type?: string }).type === "text")
					.map((b) => (b as { text?: string }).text ?? "")
					.join("")
			: "";

/** User and assistant texts in entry order from the committed transcript, then the streaming partial. */
export function messages(state: Rendered): Message[] {
	const out: Message[] = [];
	for (const e of state.entries) {
		if (e.kind !== "pi.user" && e.kind !== "pi.assistant") continue;
		for (const m of (e as { model?: Array<{ role: string; content?: unknown }> }).model ?? []) {
			if (m.role !== "user" && m.role !== "assistant") continue;
			const text = textOf(m.content);
			if (text) out.push({ entry: e.id, role: m.role, text, final: true });
		}
	}
	const live = state.view?.docs?.["pi.live"] as
		| { generation?: { message?: { content?: unknown } } }
		| undefined;
	const partial = textOf(live?.generation?.message?.content);
	if (partial) out.push({ entry: -1, role: "assistant", text: partial, final: false });
	return out;
}

/** Whether a run is working (the live run document is present). */
export const working = (state: Pick<Rendered, "view">): boolean =>
	Boolean((state.view?.docs?.["pi.live"] as { run?: unknown } | undefined)?.run);

/** The running answer's tool calls (the live run document's tools), for an activity line. */
export function activeTools(
	state: Pick<Rendered, "view">,
): Array<{ callId: string; name: string; status: string }> {
	const tools = (state.view?.docs?.["pi.live"] as { tools?: unknown } | undefined)?.tools;
	if (!Array.isArray(tools)) return [];
	return tools.map((t: { callId?: unknown; name?: unknown; status?: unknown }) => ({
		callId: String(t.callId ?? ""),
		name: String(t.name ?? ""),
		status: String(t.status ?? ""),
	}));
}
