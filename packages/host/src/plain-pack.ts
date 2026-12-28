// Plain tool packs: a module with no Pi API inside (JSON Schema parameters, an async handler, a precise permission
// declaration, optional prompt/setup/teardown), as Durable Kit's toolpack defined them. `plainToolPack` turns one
// into a byoagnt ToolPack. A standalone host has no authorization and no sandbox: a pack runs with the host
// process's authority, and `permissions` is a declaration a guard can enforce, not an enforcement by this kit.
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ToolPack } from "./host";

/** A JSON Schema object, for example from @earendil-works/pi-schema's builders. */
export type JsonSchema = { readonly type?: string; readonly [k: string]: unknown };
export interface PlainTool {
	readonly name: string;
	readonly label?: string;
	readonly description: string;
	readonly parameters: JsonSchema;
	/** "safe": idempotent or read-only, may rerun after a crash. Default: never rerun. */
	readonly replay?: "safe";
	/** Returns anything JSON-serialisable (strings pass through). Throw, or return `{ok:false}`, for an error. */
	readonly handler: (args: never, context: { readonly signal: AbortSignal }) => Promise<unknown>;
}
/**
 * What the pack needs from the machine; paths are absolute, absent means none. `exec`: executables it starts;
 * `network`: "none" or the hosts it contacts; `filesystem`: what it reads and writes; `env`: variables it reads;
 * `requires`: anything else a host must provide.
 */
export interface PermissionNeed {
	readonly exec?: readonly string[];
	readonly network?: "none" | { readonly hosts: readonly string[] };
	readonly filesystem?: { readonly read?: readonly string[]; readonly write?: readonly string[] };
	readonly env?: readonly string[];
	readonly requires?: readonly string[];
	readonly notes?: string;
}
export interface PlainToolPack {
	readonly name: string;
	readonly version?: string;
	readonly tools: readonly PlainTool[];
	readonly permissions: PermissionNeed;
	readonly prompt?: string;
	setup?(): Promise<unknown>;
	teardown?(): Promise<void>;
}

const TOOL = /^[a-z][a-z0-9_]{0,63}$/;
const PACK = /^[a-z][a-z0-9_-]{0,63}$/;
const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Human-readable problems; [] means the pack can be loaded. */
export function plainPackErrors(pack: unknown): string[] {
	const out: string[] = [];
	if (!pack || typeof pack !== "object") return ["pack is not an object"];
	const p = pack as Partial<PlainToolPack>;
	if (typeof p.name !== "string" || !PACK.test(p.name)) out.push("name must match ^[a-z][a-z0-9_-]{0,63}$");
	if (!Array.isArray(p.tools) || p.tools.length === 0) out.push("tools must be a non-empty array");
	const perm = p.permissions;
	if (!perm || typeof perm !== "object") out.push("permissions must be declared (use {} for none)");
	else {
		for (const key of ["exec", "env", "requires"] as const)
			if (perm[key] !== undefined && !strings(perm[key]))
				out.push(`permissions.${key} must be a string array`);
		for (const path of [
			...(perm.exec ?? []),
			...(perm.filesystem?.read ?? []),
			...(perm.filesystem?.write ?? []),
		])
			if (!path.startsWith("/")) out.push(`permission path is not absolute: ${path}`);
		if (perm.network !== undefined && perm.network !== "none" && !strings(perm.network?.hosts))
			out.push("permissions.network must be 'none' or { hosts: string[] }");
	}
	const seen = new Set<string>();
	for (const t of p.tools ?? []) {
		if (!t || typeof t !== "object") {
			out.push("tool is not an object");
			continue;
		}
		if (typeof t.name !== "string" || !TOOL.test(t.name))
			out.push(`tool name ${String(t.name)} must match ^[a-z][a-z0-9_]{0,63}$`);
		if (seen.has(t.name)) out.push(`duplicate tool ${t.name}`);
		seen.add(t.name);
		if (typeof t.description !== "string" || !t.description.trim())
			out.push(`${t.name}: description required`);
		if (!t.parameters || typeof t.parameters !== "object" || t.parameters.type !== "object")
			out.push(`${t.name}: parameters must be an object schema`);
		if (typeof t.handler !== "function") out.push(`${t.name}: handler must be a function`);
	}
	return out;
}

/** The declaration as byoagnt's string list: `exec:/bin/x`, `network:none`, `network:host`, `read:/p`, `write:/p`, `env:X`, `requires:x`. */
export function permissionList(need: PermissionNeed): string[] {
	return [
		...(need.exec ?? []).map((x) => `exec:${x}`),
		...(need.network === undefined
			? []
			: need.network === "none"
				? ["network:none"]
				: need.network.hosts.map((h) => `network:${h}`)),
		...(need.filesystem?.read ?? []).map((x) => `read:${x}`),
		...(need.filesystem?.write ?? []).map((x) => `write:${x}`),
		...(need.env ?? []).map((x) => `env:${x}`),
		...(need.requires ?? []).map((x) => `requires:${x}`),
	];
}

const outputText = (result: unknown) => (typeof result === "string" ? result : JSON.stringify(result));

/** A plain pack as a byoagnt ToolPack; throws for an invalid one. The handler gets the call's abort signal. */
export function plainToolPack(pack: PlainToolPack): ToolPack {
	const errors = plainPackErrors(pack);
	if (errors.length) throw new Error(`invalid tool pack: ${errors.join("; ")}`);
	const tools: ToolRegistration[] = pack.tools.map(
		(tool) =>
			defineTool({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				...(tool.replay ? { replay: tool.replay } : {}),
				execute: async (args, _api, context) => {
					const signal = context.abortSignal ?? new AbortController().signal;
					const result = await tool.handler(args as never, { signal });
					const failed = !!result && typeof result === "object" && (result as { ok?: unknown }).ok === false;
					return {
						output: [{ type: "text", text: outputText(result) }],
						...(failed ? { isError: true } : {}),
					};
				},
			}) as ToolRegistration,
	);
	const setup = pack.setup?.bind(pack);
	const teardown = pack.teardown?.bind(pack);
	return {
		name: pack.name,
		permissions: permissionList(pack.permissions),
		tools,
		...(pack.prompt ? { prompt: pack.prompt } : {}),
		...(setup
			? {
					setup: async () => {
						await setup();
					},
				}
			: {}),
		...(teardown ? { teardown } : {}),
	};
}
