import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyOps, type Entry, type Frame, type View, validFrame } from "@byoagnt/client";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { bundle } from "../../../scripts/check-contract";
import {
	connOf,
	DEFAULT_CONN,
	type Scenario,
	type ScenarioStep,
	type TraceStep,
	verifyHostTrace,
} from "../../conformance/src";
import type { AgentHost, Connection } from "../src";
import { answer, callTool, fixture, uiPart, until } from "./support";

const responses: Record<string, ReturnType<typeof answer>[]> = {
	"prompt-answer": [answer("Hello from the fixture.")],
	"tool-round": [callTool("echo", { text: "ping" }, "call_echo_1"), answer("The tool said ping.")],
	"busy-inputs": [
		callTool("gate", { name: "g1" }, "call_gate_1"),
		answer("First answer."),
		answer("Second answer."),
		answer("Third answer."),
	],
	abort: [callTool("gate", { name: "never" }, "call_gate_2")],
	"passive-write": [],
	"window-resume": [answer("One."), answer("Two."), answer("Three."), answer("Four.")],
	"exactly-once": [answer("Only once.")],
	"fill-gap": [1, 2, 3, 4, 5].map((n) => answer(`Answer ${n}.`)),
	"load-earlier": [1, 2, 3].map((n) => answer(`Answer ${n}.`)),
	"two-clients": [callTool("gate", { name: "g1" }, "call_gate_1"), answer("Done, and I saw the steer.")],
	"ui-part": [
		callTool("show_part", { partId: "part_profile_1" }, "call_part_1"),
		answer("Pick a profile in the form above."),
	],
	"model-error": [
		fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "fixture provider failure",
			timestamp: 1767225600000,
		}),
	],
};
/** Every committed entry of the host's conversation, oldest first: the Session's full transcript. */
async function fullTranscript(host: AgentHost): Promise<Entry[]> {
	const out: Entry[] = [];
	let cursor: Parameters<AgentHost["conversation"]["entries"]>[2];
	do {
		const page = await host.conversation.entries({ order: "ascending" }, 200, cursor, BACKGROUND_CONTEXT);
		out.push(...(JSON.parse(JSON.stringify(page.items)) as Entry[]));
		cursor = page.next;
	} while (cursor);
	return out;
}
/** Requests sent only once a gate tool is running, so they meet a busy Session. */
const whileRunning = new Set(["req-busy-2", "req-abort-queued", "req-b-1"]);
/** Requests after whose reply the gate is released. */
const releaseAfter = new Set(["req-busy-4", "req-b-1"]);
for (const file of readdirSync(join(bundle, "scenarios")))
	test(`host conforms: ${file}`, async () => {
		const scenario = JSON.parse(readFileSync(join(bundle, "scenarios", file), "utf8")) as Scenario;
		const s = await fixture(
			responses[scenario.scenario] ?? [],
			undefined,
			scenario.scenario === "prompt-answer",
			scenario.scenario === "ui-part",
		);
		const trace: TraceStep[] = [],
			received = new Map<string, Frame[]>(),
			values = new Map<string, unknown>(),
			ids = new Map<string, string>(),
			connections = new Map<string, Connection>();
		let expectedBefore: number | undefined,
			from: number | undefined,
			base: View | undefined,
			previous: { sent: Frame; recordedNext: unknown; next: unknown } | undefined,
			transcript: Entry[] = [];
		const tag = (conn: string) => (conn === DEFAULT_CONN ? {} : { conn });
		/** Each connection of the scenario is a real connection of the kit host, opened on first use. */
		const connection = (conn: string): Connection => {
			let c = connections.get(conn);
			if (!c) {
				const frames: Frame[] = [];
				received.set(conn, frames);
				c = s.host.connect(
					(f) => {
						trace.push({ host: f, ...tag(conn) });
						frames.push(f);
						if (f.type === "view") {
							values.set(f.attachment as string, applyOps(values.get(f.attachment as string), f.ops));
							if (f.seq === 1) base = values.get(f.attachment as string) as View;
						}
					},
					(reason) => trace.push({ close: reason, ...tag(conn) }),
				);
				connections.set(conn, c);
			}
			return c;
		};
		const live = () => ([...values.values()].at(-1) as View | undefined)?.docs["pi.live"];
		try {
			for (let i = 0; i < scenario.steps.length; i++) {
				const step = scenario.steps[i] as ScenarioStep;
				const original = step.client;
				if (!original) continue;
				const conn = connOf(step),
					c = connection(conn);
				const frame = structuredClone(original);
				if (frame.type === "detach") {
					frame.attachment = ids.get(frame.attachment as string);
					expectedBefore = (values.get(frame.attachment as string) as View).entries.at(-1)?.id;
				}
				if (frame.type === "attach" && (frame.window as { from?: number } | undefined)?.from !== undefined) {
					from = (expectedBefore ?? 0) + 1;
					frame.window = { ...(frame.window as object), from };
				}
				if (frame.type === "read_entries" && validFrame(original, "client")) {
					// Bounds come from what this host delivered, never from captured ids.
					if (frame.cursor !== undefined && previous && frame.cursor === previous.recordedNext) {
						Object.assign(frame, previous.sent, { id: frame.id, cursor: previous.next });
					} else if (frame.cursor === undefined) {
						if (frame.order === "ascending") frame.min = from;
						if (frame.max !== undefined) frame.max = base?.before;
					}
				}
				if (frame.request_id === "req-forge-1") {
					// The captured driver withdrew the part (a host-originated entry) before the forged write.
					await s.host.append(
						{ kind: "oqto.ui", data: uiPart("part_profile_1", "withdrawn", "call_part_1") },
						"part-part_profile_1-withdrawn",
					);
					await until(
						() =>
							([...values.values()].at(-1) as View | undefined)?.entries.filter((e) => e.kind === "oqto.ui")
								.length === 2,
						"withdrawn part",
					);
				}
				if (whileRunning.has(frame.request_id as string))
					await until(
						() => ((live()?.tools ?? []) as { status: string }[]).some((t) => t.status === "running"),
						"running gate",
					);
				trace.push({ client: frame, ...tag(conn) });
				const closing = scenario.steps[i + 1]?.close;
				if (closing !== undefined) {
					// The recorded host closed this connection instead of answering.
					await expect(c.request(frame)).rejects.toMatchObject({ reason: closing });
					expect(trace.at(-1)).toEqual({ close: closing, ...tag(conn) });
					continue;
				}
				const reply = await c.request(frame);
				if (frame.type === "read_entries") {
					const recorded = scenario.steps.slice(i + 1).find((later) => later.host?.id === original.id)?.host;
					const sent = { ...frame };
					delete sent.cursor;
					previous = { sent, recordedNext: recorded?.next, next: reply.next };
				}
				if (frame.type === "attach" && reply.type === "attached") {
					const golden = scenario.steps
						.slice(i + 1)
						.find((later) => later.host?.type === "attached" && connOf(later) === conn)?.host;
					if (golden) ids.set(golden.attachment as string, reply.attachment as string);
				}
				if (releaseAfter.has(frame.request_id as string)) s.gate("g1").release();
				for (let j = i + 1; j < scenario.steps.length && !scenario.steps[j]?.client; j++) {
					const later = scenario.steps[j] as ScenarioStep;
					const target = later.host;
					if (target?.type !== "receipt") continue;
					// Receipt repeats with an id are direct replies, already present; pushes are status barriers.
					const frames = () => received.get(connOf(later)) ?? [];
					await until(
						() =>
							frames().some(
								(f) =>
									f.type === "receipt" && f.request_id === target.request_id && f.status === target.status,
							),
						`receipt ${target.request_id} ${target.status} on ${connOf(later)}`,
					);
				}
			}
			await s.host.refresh();
			transcript = await fullTranscript(s.host);
		} finally {
			await s.host.close();
		}
		// Relational: the same kinds in the same order; ids and content may differ from the capture.
		expect(transcript.map((e) => e.kind)).toEqual((scenario.full_transcript ?? []).map((e) => e.kind));
		verifyHostTrace(scenario, trace, {
			...(expectedBefore === undefined ? {} : { expectedBefore }),
			transcript,
		});
		if (scenario.expect.closed !== undefined)
			expect(trace.filter((t) => t.close).map((t) => connOf(t))).toEqual(scenario.expect.closed as string[]);
	}, 20000);
