import { createHash } from "node:crypto";
import {
	type Entry,
	type Frame,
	MemoryCache,
	SessionClient,
	type SessionState,
	validFrame,
} from "@byoagnt/client";
export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
			.join(",")}}`;
	return JSON.stringify(value);
}
export const hashValue = (value: unknown): string =>
	createHash("sha256").update(canonical(value)).digest("hex");
/** The connection a step without `conn` belongs to. */
export const DEFAULT_CONN = "a";
export interface ScenarioStep {
	client?: Frame;
	host?: Frame;
	value_sha256?: string;
	/** The connection of the step; absent means the first connection (`DEFAULT_CONN`). */
	conn?: string;
	/** The host closed this step's connection, for example `duplicate_id`. */
	close?: string;
}
export interface Scenario {
	session: string;
	attachment: string;
	scenario: string;
	steps: ScenarioStep[];
	final_value: unknown;
	full_transcript?: Entry[];
	expect: Record<string, unknown>;
}
export const connOf = (step: { conn?: string }): string => step.conn ?? DEFAULT_CONN;
/** The final status of every request each connection heard of, from `expect.receipts_by_conn`. */
function finalStatuses(scenario: Scenario): Map<string, Map<string, string>> {
	const out = new Map<string, Map<string, string>>();
	const byConn = (scenario.expect.receipts_by_conn ?? {}) as Record<string, Record<string, string[]>>;
	for (const [conn, receipts] of Object.entries(byConn))
		out.set(conn, new Map(Object.entries(receipts).map(([id, statuses]) => [id, statuses.at(-1) as string])));
	return out;
}
function checkReceipts(scenario: Scenario, conn: string, receipts: Record<string, { status: string }>): void {
	for (const [id, status] of finalStatuses(scenario).get(conn) ?? [])
		if (receipts[id]?.status !== status)
			throw new Error(`${scenario.scenario}: connection ${conn} holds ${id} as ${receipts[id]?.status}`);
}
/**
 * Replay the recorded host frames into one client per connection. A `close` step disconnects
 * that connection's client; no frame may follow on it. Every view hash is checked on the
 * connection that received it; the first connection ends at `final_value`.
 */
function replaySessions(scenario: Scenario) {
	const clients = new Map<string, SessionClient>(),
		closed = new Set<string>(),
		ids = new Map<string, Map<string, string>>();
	const clientOf = (conn: string) => {
		let client = clients.get(conn);
		if (!client) {
			client = new SessionClient(scenario.session);
			clients.set(conn, client);
		}
		return client;
	};
	let count = 0;
	for (const step of scenario.steps) {
		const conn = connOf(step);
		if (closed.has(conn) && (step.host || step.close))
			throw new Error(`${scenario.scenario}: frame on closed connection ${conn}`);
		if (step.close) {
			const client = clientOf(conn);
			client.disconnect();
			closed.add(conn);
			if (client.snapshot.attachment !== null || client.snapshot.connected)
				throw new Error(`${scenario.scenario}: connection ${conn} still attached after close`);
			continue;
		}
		const client = clientOf(conn);
		if (step.client?.type === "attach" && step.client.v === 0 && step.client.session === scenario.session) {
			const sent: Frame[] = [];
			client.connect({ send: (frame) => void sent.push(frame), subscribe: () => () => {} });
			const mine = sent.find((f) => f.type === "attach");
			if (!mine) throw new Error("Client did not attach");
			const mapping = ids.get(conn) ?? new Map<string, string>();
			mapping.set(step.client.id as string, mine.id as string);
			ids.set(conn, mapping);
		} else if (step.client?.type === "detach") client.detach();
		if (!step.host) continue;
		const frame = structuredClone(step.host);
		if (typeof frame.id === "string") {
			const mine = ids.get(conn)?.get(frame.id);
			if (mine) frame.id = mine;
			else if (frame.type === "receipt") delete frame.id;
			else continue; // A driver's deliberate refusal is not this client's attachment.
		}
		client.receive(frame);
		if (step.value_sha256) {
			if (hashValue(client.snapshot.view) !== step.value_sha256)
				throw new Error(`${scenario.scenario}: view hash mismatch on connection ${conn}`);
			count++;
		}
	}
	if (canonical(clientOf(DEFAULT_CONN).snapshot.view) !== canonical(scenario.final_value))
		throw new Error("Final value mismatch");
	for (const [conn, client] of clients) checkReceipts(scenario, conn, client.snapshot.receipts);
	return { count, clients };
}

/** Replay exact hashes with real attachment/request correlation, without a cache. */
export function replayClient(scenario: Scenario): number {
	return replaySessions(scenario).count;
}

/** Final semantic state from the same checked replay, for renderer fixture tests. */
export function replayClientState(scenario: Scenario, conn = DEFAULT_CONN): SessionState {
	const client = replaySessions(scenario).clients.get(conn);
	if (!client) throw new Error(`No recorded connection ${conn}`);
	return client.snapshot;
}
export interface ConnectionReplay {
	entries: Entry[];
	gaps: number;
	earlier: boolean;
	/** The host closed this connection (a `close` step). */
	closed: boolean;
}
export interface CachedReplay {
	hashes: number;
	/** `read_entries` the client produced, each equal to the recorded one up to its id. */
	reads: number;
	/** Clients started from the cache of the previous one (one per re-attach). */
	restarts: number;
	/** The first connection's transcript. */
	entries: Entry[];
	gaps: number;
	earlier: boolean;
	/** Every connection's client at the end, by connection name. */
	connections: Record<string, ConnectionReplay>;
}
/** Let every queued microtask run (cache loads, page handling, the next page request). */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const without = (frame: Frame, ...keys: string[]) => {
	const copy = { ...frame };
	for (const key of keys) delete copy[key];
	return canonical(copy);
};
/** One connection of a cached replay: its own client, cache and channel. */
interface Peer {
	client: SessionClient;
	make: () => SessionClient;
	sent: Frame[];
	receive: ((frame: unknown) => void) | undefined;
	close: (() => void) | undefined;
	/** Recorded request ids on this connection, to the client's own. */
	ids: Map<string, string>;
	/** Every recorded request id on this connection, to tell a driver's reused id. */
	recorded: Set<string>;
	attached: boolean;
	closed: boolean;
	consumed: number;
	operation: Promise<void> | undefined;
	finished: boolean;
}
/**
 * Replay a scenario through the caching client, one client per connection. Each client attaches
 * as its connection does; each re-attach is a fresh client started from the previous one's cache
 * (fast start). The scenario's `read_entries` are produced by `fillGap()` and `loadEarlier()` and
 * must equal the recorded requests up to their ids; the recorded pages answer them. Requests the
 * scenario's driver sent (inputs, deliberate refusals, a reused id) are not the client's; their
 * replies are fed as is. A `close` step closes that connection's channel.
 */
export async function replayCached(scenario: Scenario): Promise<CachedReplay> {
	const reads = scenario.steps.filter(
		(s) => s.client?.type === "read_entries" && validFrame(s.client, "client"),
	);
	const pageSize = (reads[0]?.client?.limit as number | undefined) ?? 50;
	const peers = new Map<string, Peer>();
	const peerOf = (conn: string): Peer => {
		const existing = peers.get(conn);
		if (existing) return existing;
		const cache = new MemoryCache();
		const first = scenario.steps.find(
			(s) =>
				connOf(s) === conn &&
				s.client?.type === "attach" &&
				s.client.v === 0 &&
				s.client.session === scenario.session,
		)?.client;
		const { from: _from, ...window } = (first?.window ?? {}) as { from?: number; min?: number; max?: number };
		const make = () => new SessionClient(scenario.session, { host: "replay", cache, pageSize, window });
		const peer: Peer = {
			client: make(),
			make,
			sent: [],
			receive: undefined,
			close: undefined,
			ids: new Map(),
			recorded: new Set(),
			attached: false,
			closed: false,
			consumed: 0,
			operation: undefined,
			finished: true,
		};
		peers.set(conn, peer);
		return peer;
	};
	const channelOf = (peer: Peer) => ({
		send: (frame: Frame) => {
			peer.sent.push(frame);
		},
		subscribe: (fn: (frame: unknown) => void, closed: () => void) => {
			peer.receive = fn;
			peer.close = closed;
			return () => {};
		},
	});
	let restarts = 0,
		produced = 0,
		hashes = 0;
	for (const step of scenario.steps) {
		const conn = connOf(step),
			peer = peerOf(conn);
		if (peer.closed && (step.host || step.close || step.client))
			throw new Error(`${scenario.scenario}: step on closed connection ${conn}`);
		if (step.close) {
			await peer.operation;
			peer.close?.();
			peer.closed = true;
			const state = peer.client.snapshot;
			if (state.connected || state.attachment !== null)
				throw new Error(`${scenario.scenario}: connection ${conn} still attached after close`);
			continue;
		}
		const request = step.client;
		if (request) {
			const id = request.id as string;
			// A reused id is the driver's deliberate fault; a client never sends one.
			const reused = peer.recorded.has(id);
			peer.recorded.add(id);
			if (reused) continue;
			if (request.type === "attach" && request.v === 0 && request.session === scenario.session) {
				if (peer.attached) {
					await peer.client.flush();
					peer.client.disconnect();
					peer.client = peer.make();
					await peer.client.restore();
					restarts++;
				}
				peer.client.connect(channelOf(peer));
				peer.attached = true;
				await settle();
				const mine = peer.sent.findLast((f) => f.type === "attach");
				if (!mine || without(mine, "id") !== without(request, "id"))
					throw new Error(`${scenario.scenario}: attach differs: ${JSON.stringify(mine)}`);
				peer.ids.set(id, mine.id as string);
			} else if (request.type === "detach") peer.client.detach();
			else if (request.type === "read_entries" && validFrame(request, "client")) {
				const client = peer.client;
				if (!peer.operation) {
					const state = client.snapshot;
					// Nothing missing and the start known: a probe of the driver's, not the client's.
					if (!state.gap && !state.earlier) continue;
					const started =
						request.order === "ascending"
							? client.fillGap(state.gaps[0])
							: state.earlier
								? client.loadEarlier()
								: undefined;
					peer.finished = false;
					peer.operation = started?.finally(() => {
						peer.finished = true;
					});
				}
				await settle();
				const index = peer.sent.findIndex((f, i) => i >= peer.consumed && f.type === "read_entries");
				const mine = peer.sent[index];
				peer.consumed = index + 1;
				if (!mine || without(mine, "id") !== without(request, "id"))
					throw new Error(`${scenario.scenario}: read differs: ${JSON.stringify(mine)}`);
				peer.ids.set(id, mine.id as string);
				produced++;
			}
			continue;
		}
		const frame = structuredClone(step.host as Frame);
		if (typeof frame.id === "string") {
			const mine = peer.ids.get(frame.id);
			if (mine) frame.id = mine;
			else delete frame.id;
			// Replies to the scenario driver's own requests are not this client's: feed them uncorrelated.
			if (!mine && frame.type !== "receipt") continue;
		}
		peer.receive?.(frame);
		if (frame.type === "entries") {
			// fillGap follows the cursor itself; loadEarlier reads one page per call.
			await settle();
			if (peer.finished) {
				await peer.operation;
				peer.operation = undefined;
			}
		}
		if (step.value_sha256) {
			if (hashValue(peer.client.snapshot.view) !== step.value_sha256)
				throw new Error(`${scenario.scenario}: view hash mismatch on connection ${conn}`);
			hashes++;
		}
	}
	const connections: Record<string, ConnectionReplay> = {};
	for (const [conn, peer] of peers) {
		await peer.operation;
		await peer.client.flush();
		const state = peer.client.snapshot;
		checkReceipts(scenario, conn, state.receipts);
		Object.defineProperty(connections, conn, {
			value: { entries: state.entries, gaps: state.gaps.length, earlier: state.earlier, closed: peer.closed },
			enumerable: true,
		});
	}
	const state = peerOf(DEFAULT_CONN).client.snapshot;
	if (canonical(state.view) !== canonical(scenario.final_value))
		throw new Error(`${scenario.scenario}: final value mismatch`);
	return {
		hashes,
		reads: produced,
		restarts,
		entries: state.entries,
		gaps: state.gaps.length,
		earlier: state.earlier,
		connections,
	};
}
