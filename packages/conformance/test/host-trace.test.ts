import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bundle } from "../../../scripts/check-contract";
import { type Scenario, type TraceStep, verifyHostTrace } from "../src";

const load = (name: string) => JSON.parse(readFileSync(join(bundle, "scenarios", name), "utf8")) as Scenario;
const scenario = load("prompt-answer.json");
// Revision 2.1 two-connection scenario: turned on with the per-connection suite.
for (const name of readdirSync(join(bundle, "scenarios")))
	test(`independent host verifier accepts captured trace ${name}`, () => {
		const golden = load(name);
		const before = golden.expect.before as number | undefined;
		verifyHostTrace(golden, golden.steps, before === undefined ? {} : { expectedBefore: before });
	});
for (const fault of [
	"reply-type",
	"reply-session",
	"receipt-id",
	"receipt-kind",
	"duplicate-reply",
	"seq",
	"base",
	"unknown-field",
	"receipt-before-entry",
	"entry-differs",
])
	test(`host verifier rejects ${fault}`, () => {
		const trace = structuredClone(scenario.steps) as TraceStep[];
		const attached = trace.find((step) => step.host?.type === "attached")?.host;
		const receipt = trace.find((step) => step.host?.type === "receipt" && step.host.id)?.host;
		const view = trace.find((step) => step.host?.type === "view")?.host;
		if (!attached || !receipt || !view) throw new Error("Missing golden frames");
		if (fault === "reply-type") {
			const step = trace.find((s) => s.host === attached);
			if (step) step.host = { type: "detached", id: attached.id, attachment: attached.attachment };
		}
		if (fault === "reply-session") attached.session = "wrong";
		if (fault === "receipt-id") receipt.request_id = "wrong";
		if (fault === "receipt-kind") receipt.kind = "follow_up";
		if (fault === "duplicate-reply") trace.push({ host: receipt });
		if (fault === "seq") view.seq = 2;
		if (fault === "base") view.ops = [];
		if (fault === "unknown-field") attached.identity = "owner";
		if (fault === "receipt-before-entry") {
			// Move the placed reply before the view frame that delivers its entry.
			const index = trace.findIndex((s) => s.host === receipt);
			const [moved] = trace.splice(index, 1);
			const first = trace.findIndex((s) => s.host?.type === "view" && s.host.seq === 2);
			trace.splice(first, 0, moved as TraceStep);
		}
		if (fault === "entry-differs") {
			const transcript = structuredClone(scenario.full_transcript ?? []);
			(transcript[0] as { kind: string }).kind = "pi.other";
			expect(() => verifyHostTrace(scenario, trace, { transcript })).toThrow("differs");
			return;
		}
		expect(() => verifyHostTrace(scenario, trace)).toThrow();
	});
const paged = load("load-earlier.json");
for (const [fault, message] of [
	["page-outside", "outside the requested range"],
	["page-order", "requested order"],
	["page-limit", "larger than its limit"],
	["page-count", "Expected 4 pages, saw 3"],
	["store", "different stores"],
] as const)
	test(`host verifier rejects ${fault}`, () => {
		const trace = structuredClone(paged.steps) as TraceStep[];
		const request = (id: string) => trace.find((s) => s.client?.id === id)?.client as Record<string, unknown>;
		const page = trace.find((s) => s.host?.type === "entries")?.host as Record<string, unknown[]>;
		if (fault === "page-outside") request("c5").max = 13;
		if (fault === "page-order") page.items?.reverse();
		if (fault === "page-limit") request("c5").limit = 1;
		const target = fault === "page-count" ? { ...paged, expect: { ...paged.expect, pages: 3 + 1 } } : paged;
		if (fault === "store") {
			const copy = structuredClone(trace.find((s) => s.host?.type === "attached")?.host) as Record<
				string,
				unknown
			>;
			copy.store = "st_other";
			copy.id = "x0";
			copy.attachment = "att_x";
			trace.splice(
				trace.length - 1,
				0,
				{ client: { type: "attach", id: "x0", v: 0, session: paged.session } },
				{ host: copy as never },
			);
		}
		expect(() => verifyHostTrace(target, trace)).toThrow(message);
	});
const two = load("two-clients.json");
const closeAt = () => two.steps.findIndex((s) => s.close !== undefined);
for (const [fault, message] of [
	["frame-after-close", "after the host closed it"],
	["no-close", "did not close connection b"],
	["ended-on-close", "after a reused id"],
	["close-without-reuse", "closed without a reused id"],
	["receipt-before-entry-on-b", "before it was delivered on b"],
	["view-on-other-connection", "another connection's attachment"],
	["receipts-by-conn", "Receipt histories differ on b"],
	["closed", "Wrong closed connections"],
	["reply-on-other-connection", "Missing/second reply"],
] as const)
	test(`host verifier rejects two-clients ${fault}`, () => {
		const trace = structuredClone(two.steps) as TraceStep[];
		let target = two;
		const at = closeAt();
		if (fault === "frame-after-close")
			trace.splice(at + 1, 0, { conn: "b", host: { type: "ended", attachment: "att_2", reason: "failed" } });
		if (fault === "no-close") trace.splice(at, 1);
		if (fault === "ended-on-close")
			trace.splice(at, 0, { conn: "b", host: { type: "ended", attachment: "att_2", reason: "failed" } });
		if (fault === "close-without-reuse") trace.splice(6, 0, { conn: "a", close: "duplicate_id" });
		if (fault === "receipt-before-entry-on-b") {
			// b's pushed placed receipt moves before b's view that delivers entry 7.
			const index = trace.findIndex((s) => s.conn === "b" && s.host?.type === "receipt");
			const [moved] = trace.splice(index, 1);
			const view = trace.findIndex((s) => s.conn === "b" && s.host?.type === "view" && s.host.seq === 2);
			trace.splice(view, 0, moved as TraceStep);
		}
		if (fault === "view-on-other-connection") {
			const view = trace.find((s) => s.conn === "b" && s.host?.type === "view" && s.host.seq === 2);
			if (view) delete view.conn;
		}
		if (fault === "receipts-by-conn") {
			const want = structuredClone(two.expect.receipts_by_conn) as Record<string, Record<string, string[]>>;
			(want.b as Record<string, string[]>)["req-a-1"] = ["placed", "done", "done"];
			target = { ...two, expect: { ...two.expect, receipts_by_conn: want } };
		}
		if (fault === "closed") target = { ...two, expect: { ...two.expect, closed: [] } };
		if (fault === "reply-on-other-connection") {
			const reply = trace.find((s) => s.conn === "b" && s.host?.id === "b2");
			if (reply) reply.conn = "a";
		}
		expect(() => verifyHostTrace(target, trace)).toThrow(message);
	});
/** prompt-answer plus a second connection whose window starts above the prompt's entry. */
function belowWindow(before: number): TraceStep[] {
	const trace = structuredClone(scenario.steps) as TraceStep[];
	const final = structuredClone(scenario.final_value) as { entries: { id: number }[]; before?: number };
	final.entries = final.entries.filter((e) => e.id === 11);
	final.before = before;
	const attached = structuredClone(trace.find((s) => s.host?.type === "attached")?.host) as Record<
		string,
		unknown
	>;
	trace.splice(
		trace.length - 1,
		0,
		{ conn: "b", client: { type: "attach", id: "b1", v: 0, session: scenario.session } },
		{ conn: "b", host: { ...attached, id: "b1", attachment: "att_b" } as never },
		{ conn: "b", host: { type: "view", attachment: "att_b", seq: 1, ops: [["r", final]] } },
		{
			conn: "b",
			client: { type: "receipt_query", id: "b2", session: scenario.session, request_id: "req-prompt-1" },
		},
		{
			conn: "b",
			host: {
				type: "receipt",
				id: "b2",
				session: scenario.session,
				request_id: "req-prompt-1",
				kind: "prompt",
				status: "done",
				entry: 7,
				answer: 11,
			},
		},
	);
	return trace;
}
test("host verifier accepts a receipt naming an entry at or below the attachment's before", () => {
	expect(() => verifyHostTrace(scenario, belowWindow(10))).not.toThrow();
});
test("host verifier rejects a receipt naming an undelivered entry above the attachment's before", () => {
	expect(() => verifyHostTrace(scenario, belowWindow(6))).toThrow("before it was delivered on b");
});
