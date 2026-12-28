import schema from "../../../contract/session-view/v0/frames.schema.json";

type Schema = Record<string, unknown>;
const definitions = schema.definitions as unknown as Record<string, Schema>;
const object = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v);
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** Interpreter for exactly the keywords used by the pinned draft, not a general JSON Schema API. */
function matches(s: Schema, value: unknown): boolean {
	if (typeof s.$ref === "string") return matches(definitions[s.$ref.split("/").pop() ?? ""] ?? {}, value);
	if ("const" in s && !equal(s.const, value)) return false;
	if (Array.isArray(s.enum) && !s.enum.some((v) => equal(v, value))) return false;
	if (Array.isArray(s.oneOf) && s.oneOf.filter((v) => matches(v, value)).length !== 1) return false;
	if (Array.isArray(s.anyOf) && !s.anyOf.some((v) => matches(v, value))) return false;
	if (Array.isArray(s.allOf) && !s.allOf.every((v) => matches(v, value))) return false;
	if (object(s.not) && matches(s.not, value)) return false;
	if (object(s.if)) {
		const branch = matches(s.if, value) ? s.then : s.else;
		if (object(branch) && !matches(branch, value)) return false;
	}
	if (s.type === "object" && !object(value)) return false;
	if (s.type === "array" && !Array.isArray(value)) return false;
	if (s.type === "string" && typeof value !== "string") return false;
	if (s.type === "integer" && (typeof value !== "number" || !Number.isInteger(value))) return false;
	if (
		typeof value === "number" &&
		((typeof s.minimum === "number" && value < s.minimum) ||
			(typeof s.maximum === "number" && value > s.maximum))
	)
		return false;
	if (typeof value === "string") {
		const length = Array.from(value).length;
		if (
			(typeof s.minLength === "number" && length < s.minLength) ||
			(typeof s.maxLength === "number" && length > s.maxLength)
		)
			return false;
		if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) return false;
	}
	if (Array.isArray(value)) {
		if (
			(typeof s.minItems === "number" && value.length < s.minItems) ||
			(typeof s.maxItems === "number" && value.length > s.maxItems)
		)
			return false;
		const items = s.items;
		if (Array.isArray(items) && !value.every((v, i) => !items[i] || matches(items[i], v))) return false;
		if (object(items) && !value.every((v) => matches(items, v))) return false;
	}
	if (object(value)) {
		if (Array.isArray(s.required) && !s.required.every((key) => Object.hasOwn(value, key))) return false;
		const properties = object(s.properties) ? s.properties : {};
		for (const [key, v] of Object.entries(value)) {
			if (Object.hasOwn(properties, key)) {
				if (!matches(properties[key] as Schema, v)) return false;
			} else if (s.additionalProperties === false) return false;
			else if (object(s.additionalProperties) && !matches(s.additionalProperties, v)) return false;
		}
	}
	return true;
}
export function validFrame(value: unknown, direction?: "client" | "host"): boolean {
	return matches(
		direction ? (definitions[`${direction}_frame`] as Schema) : (schema as unknown as Schema),
		value,
	);
}
export function validView(value: unknown): boolean {
	return matches(definitions.conversation_view as Schema, value);
}
