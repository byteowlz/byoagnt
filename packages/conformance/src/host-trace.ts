import { applyOps, type Entry, type Frame, type View, validView } from "@byoagnt/client";
import Ajv from "ajv";
import schema from "../../../contract/session-view/v0/frames.schema.json";
import operations from "../../../contract/session-view/v0/operations.json";
import { canonical, connOf, DEFAULT_CONN, type Scenario } from "./replay";

const validate = new Ajv({ strict: false }).compile(schema);
export interface TraceStep {
	client?: Frame;
	host?: Frame;
	/** The connection of the step; absent means the first connection. */
	conn?: string;
	/** The host closed this step's connection, with the reason (`duplicate_id`, `malformed`). */
	close?: string;
}
const check = (condition: unknown, message: string): void => {
	if (!condition) throw new Error(message);
};
export interface TraceOptions {
	/** The resume boundary the driver expects instead of the captured numeric `before`. */
	expectedBefore?: number;
	/** The Session's full transcript as the host committed it; default the scenario's. */
	transcript?: Entry[];
}
function verifyReply(request: Frame, f: Frame): void {
	const replyType =
		request.type === "attach"
			? "attached"
			: request.type === "detach"
				? "detached"
				: request.type === "read_entries"
					? "entries"
					: "receipt";
	check(f.type === "error" || f.type === replyType, "Mismatched reply type");
	if (f.type === "attached") check(f.session === request.session, "Wrong attached Session");
	if (f.type === "detached") check(f.attachment === request.attachment, "Wrong detached attachment");
	if (f.type === "entries") verifyPage(request, f);
	if (f.type !== "receipt") return;
	check(f.session === request.session && f.request_id === request.request_id, "Receipt correlation mismatch");
	if (request.type !== "receipt_query")
		check(
			f.kind === (request.type === "submit" ? (request.input as { kind: string }).kind : request.type),
			"Wrong receipt kind",
		);
}
/** An entries reply stays inside its request: bounds, order and page size. */
function verifyPage(request: Frame, f: Frame): void {
	check(f.session === request.session, "Wrong entries Session");
	const ids = (f.items as Entry[]).map((e) => e.id);
	check(ids.length <= ((request.limit as number | undefined) ?? 50), "Page larger than its limit");
	const min = (request.min as number | undefined) ?? 0,
		max = (request.max as number | undefined) ?? Number.POSITIVE_INFINITY;
	check(
		ids.every((id) => id >= min && id <= max),
		"Entry outside the requested range",
	);
	const descending = (request.order ?? "descending") === "descending";
	check(
		ids.every((id, i) => i === 0 || (descending ? id < (ids[i - 1] as number) : id > (ids[i - 1] as number))),
		"Page not in the requested order",
	);
}
/** What the verifier keeps per connection. */
interface Conn {
	requests: Map<string, Frame>;
	answered: Set<string>;
	/** Entry ids delivered on this connection by view frames and entries replies. */
	seen: Set<number>;
	attachments: Set<string>;
	histories: Record<string, string[]>;
	/** A request reused this id: the host must close the connection before anything else. */
	reused: string | undefined;
	closed: string | undefined;
	last: View | undefined;
}
const own = <T>(record: Record<string, T>, key: string, value: T) =>
	Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
/**
 * Check a host's trace relationally. Steps carry the connection they belong to (default the
 * first): ids, replies, delivered entries, receipt histories and ordering are per connection;
 * a reused id must close its connection, whose attachments then end silently.
 */
export function verifyHostTrace(scenario: Scenario, trace: TraceStep[], options: TraceOptions = {}): void {
	const { expectedBefore } = options;
	const transcript = new Map<number, string>();
	for (const entry of options.transcript ?? scenario.full_transcript ?? [])
		transcript.set(entry.id, canonical(entry));
	const seen = new Set<number>(),
		stores = new Set<unknown>(),
		gaps: boolean[] = [];
	let pages = 0;
	const conns = new Map<string, Conn>();
	const connOfName = (name: string): Conn => {
		let c = conns.get(name);
		if (!c) {
			c = {
				requests: new Map(),
				answered: new Set(),
				seen: new Set(),
				attachments: new Set(),
				histories: {},
				reused: undefined,
				closed: undefined,
				last: undefined,
			};
			conns.set(name, c);
		}
		return c;
	};
	const remember = (conn: Conn, entries: Entry[]) => {
		for (const entry of entries) {
			check(
				transcript.get(entry.id) === canonical(entry),
				`Entry ${entry.id} differs from the Session's entry`,
			);
			seen.add(entry.id);
			conn.seen.add(entry.id);
		}
	};
	const attachments = new Map<
		string,
		{ seq: number; open: boolean; value: unknown; from: number | undefined; conn: string }
	>();
	const kinds = new Map<string, string>(),
		errors = new Map<string, string>(),
		opsSeen: Record<string, number> = {};
	let ran = false,
		splice = false;
	for (const step of trace) {
		const name = connOf(step),
			conn = connOfName(name);
		check(!conn.closed, `Step on connection ${name} after the host closed it`);
		if (step.close !== undefined) {
			if (step.close === "duplicate_id") check(conn.reused, `Connection ${name} closed without a reused id`);
			conn.closed = step.close;
			conn.reused = undefined;
			// The connection's attachments end silently.
			for (const id of conn.attachments) {
				const state = attachments.get(id);
				if (state) state.open = false;
			}
			continue;
		}
		if (step.client) {
			const id = step.client.id as string;
			check(!conn.reused, `Request on connection ${name} after a reused id`);
			if (conn.requests.has(id)) conn.reused = id;
			else conn.requests.set(id, step.client);
			continue;
		}
		const f = step.host;
		check(!conn.reused, `Host frame on connection ${name} after a reused id; the host must close it`);
		check(f && validate(f), `Frame violates pinned schema: ${JSON.stringify(validate.errors)}`);
		if (!f) continue;
		if ("id" in f) {
			check(conn.requests.has(f.id as string) && !conn.answered.has(f.id as string), "Missing/second reply");
			conn.answered.add(f.id as string);
			verifyReply(conn.requests.get(f.id as string) as Frame, f);
		}
		if (f.type === "attached") {
			stores.add(f.store);
			check(stores.size === 1, "One host announced different stores");
			check(!attachments.has(f.attachment as string), "Attachment id reused");
			const from = (conn.requests.get(f.id as string)?.window as { from?: number } | undefined)?.from;
			attachments.set(f.attachment as string, { seq: 0, open: true, value: null, from, conn: name });
			conn.attachments.add(f.attachment as string);
		}
		if (f.type === "view") {
			const state = attachments.get(f.attachment as string);
			check(state?.conn === name, "View for another connection's attachment");
			check(state?.open && f.seq === state.seq + 1, "View sequence/lifetime violation");
			if (!state) throw new Error("Unknown attachment");
			const ops = f.ops as unknown[][];
			if (f.seq === 1) {
				check(ops[0]?.[0] === "r" && validView(ops[0]?.[1]), "Missing base");
				if (state.from !== undefined) gaps.push((ops[0]?.[1] as View | undefined)?.before !== state.from - 1);
			}
			for (const op of ops) {
				const verb = op[0] as string;
				opsSeen[verb] = (opsSeen[verb] ?? 0) + 1;
				if (verb === "s" && canonical(op[1]) === canonical(["docs", "pi.live", "run"])) ran = true;
				if (verb === "p" && canonical(op[1]) === canonical(["entries"]) && op[2] === 0 && Number(op[3]) > 0)
					splice = true;
			}
			state.value = applyOps(state.value, f.ops);
			state.seq = f.seq as number;
			conn.last = state.value as View;
			if (conn.last.docs["pi.live"]?.run) ran = true;
			remember(conn, conn.last.entries);
		}
		if (f.type === "entries") {
			remember(conn, f.items as Entry[]);
			pages++;
		}
		if (f.type === "detached" || f.type === "ended") {
			const state = attachments.get(f.attachment as string);
			check(state?.open && state.conn === name, "Closing unknown/closed attachment");
			if (state) state.open = false;
		}
		if (f.type === "receipt") {
			const open = [...conn.attachments].map((id) => attachments.get(id)).filter((a) => a?.open);
			// On an attached connection: delivered here, or at or below an attachment's before.
			if (open.length > 0)
				for (const field of ["entry", "answer"]) {
					const n = f[field];
					if (typeof n !== "number") continue;
					const below = open.some((a) => {
						const before = (a?.value as View | null)?.before;
						return typeof before === "number" && n <= before;
					});
					check(conn.seen.has(n) || below, `Receipt names entry ${n} before it was delivered on ${name}`);
				}
			const id = f.request_id as string,
				status = f.status as string,
				kind = f.kind as string;
			check(!kinds.has(id) || kinds.get(id) === kind, "Receipt changed kind");
			kinds.set(id, kind);
			const history = conn.histories[id] ?? [],
				before = history.at(-1);
			if (before && before !== status)
				check(
					(operations.receipts.transitions as Record<string, string[]>)[before]?.includes(status),
					"Receipt regressed",
				);
			history.push(status);
			own(conn.histories, id, history);
		}
		if (f.type === "error") errors.set(f.id as string, f.code as string);
	}
	const client = new Map<string, Frame>();
	for (const [name, conn] of conns) {
		check(!conn.reused, `A reused id did not close connection ${name}`);
		check(conn.requests.size === conn.answered.size, `Unanswered client frame on ${name}`);
		for (const [id, frame] of conn.requests) client.set(id, frame);
	}
	const main = conns.get(DEFAULT_CONN);
	const last = main?.last ?? [...conns.values()].findLast((c) => c.last)?.last;
	const histories = main?.histories ?? {};
	check(last, "No final view");
	if (!last) throw new Error("No final view");
	const expected = scenario.expect,
		live = last.docs["pi.live"] ?? {};
	for (const [key, want] of Object.entries(expected))
		switch (key) {
			case "entry_kinds":
				check(canonical(last.entries.map((e) => e.kind)) === canonical(want), "Wrong entry kinds");
				break;
			case "receipts":
				for (const [id, statuses] of Object.entries(want as Record<string, string[]>))
					check(
						canonical(histories[id]) === canonical(statuses),
						`Receipt history differs: ${id} ${canonical(histories[id])}`,
					);
				break;
			case "errors": {
				const resolved = new Map<string, string>();
				for (const [ref, code] of Object.entries(want as Record<string, string>)) {
					const ids = client.has(ref)
						? [ref]
						: [...client].filter(([id, f]) => f.request_id === ref && errors.has(id)).map(([id]) => id);
					check(ids.length === 1 && errors.get(ids[0] ?? "") === code, `Expected error absent: ${ref}`);
					resolved.set(ids[0] as string, code);
				}
				check(canonical([...resolved].sort()) === canonical([...errors].sort()), "Unexpected errors");
				break;
			}
			case "idle":
				check(!("run" in live) === want, "Wrong idle state");
				break;
			case "run_failure":
				check((live.runFailure as { reason?: string } | undefined)?.reason === want, "Wrong failure");
				break;
			case "never_ran":
				check(!ran === want, "Passive write ran model");
				break;
			case "before":
				check(last.before === (expectedBefore ?? want), "Wrong resume boundary");
				break;
			case "splice_seen":
				check(splice === want, "Missing window splice");
				break;
			case "min_ops":
				for (const [verb, n] of Object.entries(want as Record<string, number>))
					check((opsSeen[verb] ?? 0) >= n, `Missing op ${verb}`);
				break;
			case "gap":
				check(gaps.some(Boolean) === want, "Wrong gap expectation");
				break;
			case "pages":
				check(pages === want, `Expected ${want} pages, saw ${pages}`);
				break;
			case "covers_transcript":
				check(
					(seen.size === transcript.size && [...transcript.keys()].every((id) => seen.has(id))) === want,
					"Delivered entries do not cover the transcript",
				);
				break;
			case "receipts_by_conn":
				for (const [name, receipts] of Object.entries(want as Record<string, Record<string, string[]>>)) {
					const got = conns.get(name)?.histories ?? {};
					check(
						canonical(got) === canonical(receipts),
						`Receipt histories differ on ${name}: ${canonical(got)}`,
					);
				}
				break;
			case "closed":
				check(
					canonical(
						[...conns]
							.filter(([, c]) => c.closed)
							.map(([name]) => name)
							.sort(),
					) === canonical([...(want as string[])].sort()),
					"Wrong closed connections",
				);
				break;
			case "assistant_entries":
				check(last.entries.filter((e) => e.kind === "pi.assistant").length === want, "Wrong answer count");
				break;
			default:
				throw new Error(`Unknown expectation ${key}`);
		}
}
