export type Refusal = "invalid_op" | "unsafe_path" | "unresolvable_path";
export class OpRefusal extends Error {
	constructor(readonly code: Refusal) {
		super(code);
	}
}
const refuse = (code: Refusal): never => {
	throw new OpRefusal(code);
};
type Container = Record<string | number, unknown> | unknown[];
const integer = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const container = (v: unknown): Container => {
	if (v === null || typeof v !== "object") return refuse("unresolvable_path");
	return v as Container;
};
function pathOf(v: unknown, nonempty: boolean): (string | number)[] {
	if (!Array.isArray(v) || (nonempty && !v.length)) return refuse("invalid_op");
	for (const seg of v) {
		if (typeof seg === "string") {
			if (["__proto__", "constructor", "prototype"].includes(seg)) refuse("unsafe_path");
		} else if (!integer(seg)) refuse("unsafe_path");
	}
	return v;
}
function read(parent: Container, key: string | number): unknown {
	if (Array.isArray(parent) && typeof key !== "number") refuse("unsafe_path");
	if (!Object.hasOwn(parent, key)) return refuse("unresolvable_path");
	return (parent as Record<string | number, unknown>)[key];
}
function resolve(root: unknown, path: (string | number)[]): Container {
	let next = root;
	for (const key of path) next = read(container(next), key);
	return container(next);
}
function put(parent: Container, key: string | number, value: unknown): void {
	Object.defineProperty(parent, key, { value, enumerable: true, writable: true, configurable: true });
}
function applyOne(root: unknown, raw: unknown): unknown {
	if (!Array.isArray(raw) || !raw.length) return refuse("invalid_op");
	const [verb, target, payload, count, items] = raw;
	const arities: Record<string, number> = { r: 2, s: 3, d: 2, a: 3, t: 3, p: 5, m: 3 };
	if (typeof verb !== "string" || !Object.hasOwn(arities, verb) || raw.length !== arities[verb])
		return refuse("invalid_op");
	if (verb === "r") return target;
	const path = pathOf(target, !["p", "m"].includes(verb));
	if (verb === "a" && typeof payload !== "string") refuse("invalid_op");
	if (verb === "t" && !integer(payload)) refuse("invalid_op");
	if (verb === "p" && (!integer(payload) || !integer(count) || !Array.isArray(items))) refuse("invalid_op");
	if (verb === "m") {
		if (
			!Array.isArray(payload) ||
			payload.some((v) => !integer(v) || v >= payload.length) ||
			new Set(payload).size !== payload.length
		)
			refuse("invalid_op");
	}
	if (verb === "p" || verb === "m") {
		const array = resolve(root, path);
		if (!Array.isArray(array)) return refuse("unresolvable_path");
		if (verb === "p") array.splice(payload as number, count as number, ...(items as unknown[]));
		else {
			const order = payload as number[];
			if (array.length !== order.length) return refuse("unresolvable_path");
			const before = [...array];
			order.forEach((source, index) => {
				array[index] = before[source];
			});
		}
		return root;
	}
	const parent = resolve(root, path.slice(0, -1));
	const key = path[path.length - 1] as string | number;
	if (Array.isArray(parent) && (typeof key !== "number" || key > parent.length)) refuse("unsafe_path");
	if (verb === "s") put(parent, key, payload);
	else if (verb === "d") {
		if (Array.isArray(parent)) {
			if (key === parent.length) refuse("unresolvable_path");
			parent.splice(key as number, 1);
		} else delete parent[key];
	} else {
		const current = read(parent, key);
		if (typeof current !== "string") return refuse("unresolvable_path");
		put(parent, key, verb === "a" ? current + payload : current.slice(payload as number));
	}
	return root;
}
/** Transactional per frame; never mutates the previous value or caller-owned ops. */
export function applyOps(value: unknown, ops: unknown): unknown {
	if (!Array.isArray(ops)) return refuse("invalid_op");
	let next = structuredClone(value);
	for (const op of structuredClone(ops)) next = applyOne(next, op);
	return next;
}
