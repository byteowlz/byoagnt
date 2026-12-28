// Generative UI parts for the demo (session-view revision 2.2, ADR-0074 in Oqto): the host
// writes them as oqto.ui entries when a tool asks. One part uses only the Oqto profile's core
// components (card, status, table, choice, form), so clients render it natively; the other
// uses charts, so clients that cannot draw them show its plain-text fallback.
import { deflateSync } from "node:zlib";

const PROFILE = { id: "oqto", version: "0.2.2" };

export const rolloutPart = {
	body: [
		"root = Stack([card])",
		"card = Card([head, state, hosts, form])",
		'head = CardHeader("Release 0.5.12", "Pick how to roll it out")',
		'state = Callout("warning", "1 host degraded", "gamma runs 0.5.9 and failed its last health check.")',
		'hosts = Table([Col("Host", ["alpha", "beta", "gamma"]), Col("Runner", ["0.5.11", "0.5.11", "0.5.9"]), Col("State", ["healthy", "healthy", "degraded"])])',
		'form = Form("rollout", btns, [FormControl("Strategy", strategy), FormControl("Note", note, "Shown in the release log")])',
		'strategy = RadioGroup("strategy", [RadioItem("Canary", "One host first, then the rest", "canary"), RadioItem("All at once", "Every host now", "all")], "canary")',
		'note = Input("note", "optional")',
		'btns = Buttons([Button("Roll out", @Answer({strategy: $strategy, note: $note})), Button("Not now", @Answer({cancelled: true}), "secondary")])',
	].join("\n"),
	fallback: [
		"== Release 0.5.12 ==",
		"Pick how to roll it out",
		"! 1 host degraded: gamma runs 0.5.9 and failed its last health check.",
		"Host  | Runner | State",
		"alpha | 0.5.11 | healthy",
		"beta  | 0.5.11 | healthy",
		"gamma | 0.5.9  | degraded",
		"Strategy: Canary / All at once",
		"Note: ____",
		"[Roll out] [Not now]",
	].join("\n"),
	answer: {
		schema: {
			type: "object",
			properties: {
				strategy: { enum: ["canary", "all"] },
				note: { type: "string" },
				cancelled: { type: "boolean" },
			},
		},
		timeoutSeconds: 900,
	},
};

export const dashboardPart = {
	body: [
		"root = Stack([card])",
		"card = Card([head, chart])",
		'head = CardHeader("Test health", "Failures per day")',
		'chart = AreaChart(["Mon", "Tue", "Wed", "Thu", "Fri"], [Series("Failed", [4, 9, 3, 6, 2])], "natural")',
	].join("\n"),
	fallback: "== Test health ==\nFailures per day\nMon 4 · Tue 9 · Wed 3 · Thu 6 · Fri 2",
};

/** The `data` of an oqto.ui entry. */
export function uiPart(
	partId: string,
	part: { body: string; fallback: string; answer?: unknown },
	call: string,
	state = "shown",
) {
	return {
		part: {
			schema: "oqto.openui.part.v1",
			partId,
			profile: PROFILE,
			body: part.body,
			fallback: part.fallback,
			...(part.answer === undefined ? {} : { answer: part.answer }),
		},
		state,
		origin: { call },
	};
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
const crc32 = (bytes: Uint8Array) => {
	let c = 0xffffffff;
	for (const b of bytes) c = (crcTable[(c ^ b) & 0xff] as number) ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
};
function chunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.length);
	out.set(new TextEncoder().encode(type), 4);
	out.set(data, 8);
	view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}

/** A small bar chart as PNG bytes (RGB), drawn without dependencies. */
export function barChartPng(values: readonly number[], width = 240, height = 120): Uint8Array {
	const max = Math.max(1, ...values);
	const rows: number[] = [];
	const slot = Math.floor(width / values.length);
	for (let y = 0; y < height; y++) {
		rows.push(0);
		for (let x = 0; x < width; x++) {
			const index = Math.floor(x / slot);
			const value = values[index] ?? 0;
			const top = height - 8 - Math.round(((height - 16) * value) / max);
			const inBar = x % slot > slot * 0.2 && x % slot < slot * 0.8 && y >= top && y < height - 8;
			const axis = y === height - 8;
			const [r, g, b] = inBar ? [232, 107, 99] : axis ? [120, 120, 130] : [24, 26, 32];
			rows.push(r, g, b);
		}
	}
	const header = new Uint8Array(13);
	const view = new DataView(header.buffer);
	view.setUint32(0, width);
	view.setUint32(4, height);
	header.set([8, 2, 0, 0, 0], 8);
	const parts = [
		new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", new Uint8Array(deflateSync(new Uint8Array(rows)))),
		chunk("IEND", new Uint8Array()),
	];
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}
