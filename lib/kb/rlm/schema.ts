// A small JSON Schema validator for the subset models are asked to follow
// (type, enum, const, properties, required, additionalProperties, items,
// min/maxItems, min/maxLength, minimum/maximum, anyOf/oneOf). Used for
// submit() of sub-agents, llm()/llm_map() structured answers and gate replies.
// Returns human-readable problems (empty = valid), like rlm-ig's validate().

export type JsonSchema = Record<string, unknown>;

const typeOf = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v;

function typeMatches(v: unknown, t: string): boolean {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}

export function validateJson(value: unknown, schema: JsonSchema | undefined, path = '$', out: string[] = [], max = 8): string[] {
  if (!schema || out.length >= max) return out;
  const s = schema as {
    type?: string | string[];
    enum?: unknown[];
    const?: unknown;
    properties?: Record<string, JsonSchema>;
    required?: string[];
    additionalProperties?: boolean | JsonSchema;
    items?: JsonSchema;
    minItems?: number;
    maxItems?: number;
    minLength?: number;
    maxLength?: number;
    minimum?: number;
    maximum?: number;
    anyOf?: JsonSchema[];
    oneOf?: JsonSchema[];
  };
  if (s.anyOf || s.oneOf) {
    const options = (s.anyOf ?? s.oneOf)!;
    if (!options.some((o) => validateJson(value, o, path, [], 1).length === 0)) out.push(`${path}: does not match any allowed shape`);
    return out;
  }
  if (s.type) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => typeMatches(value, t))) {
      out.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
      return out;
    }
  }
  if (s.enum && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    out.push(`${path}: must be one of ${s.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }
  if ('const' in s && JSON.stringify(s.const) !== JSON.stringify(value)) out.push(`${path}: must equal ${JSON.stringify(s.const)}`);
  if (typeof value === 'string') {
    if (s.minLength != null && value.length < s.minLength) out.push(`${path}: shorter than ${s.minLength} characters`);
    if (s.maxLength != null && value.length > s.maxLength) out.push(`${path}: longer than ${s.maxLength} characters`);
  }
  if (typeof value === 'number') {
    if (s.minimum != null && value < s.minimum) out.push(`${path}: below ${s.minimum}`);
    if (s.maximum != null && value > s.maximum) out.push(`${path}: above ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (s.minItems != null && value.length < s.minItems) out.push(`${path}: needs at least ${s.minItems} items, got ${value.length}`);
    if (s.maxItems != null && value.length > s.maxItems) out.push(`${path}: allows at most ${s.maxItems} items, got ${value.length}`);
    if (s.items) value.forEach((v, i) => validateJson(v, s.items, `${path}[${i}]`, out, max));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const k of s.required ?? []) if (!(k in obj) || obj[k] === undefined) out.push(`${path}: missing required key "${k}"`);
    for (const [k, sub] of Object.entries(s.properties ?? {})) if (k in obj && obj[k] !== undefined) validateJson(obj[k], sub, `${path}.${k}`, out, max);
    if (s.additionalProperties === false) {
      for (const k of Object.keys(obj)) if (!(k in (s.properties ?? {}))) out.push(`${path}: unexpected key "${k}"`);
    }
  }
  return out.slice(0, max);
}

/**
 * Parse a model's JSON reply, tolerating a code fence or prose around one
 * JSON value. Throws with a short message when no JSON value is found.
 */
export function parseJsonReply(text: string): unknown {
  const t = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(t);
  const body = fenced ? fenced[1] : t;
  try {
    return JSON.parse(body);
  } catch {
    const start = body.search(/[[{]/);
    if (start >= 0) {
      const open = body[start];
      const close = open === '[' ? ']' : '}';
      const end = body.lastIndexOf(close);
      if (end > start) {
        try {
          return JSON.parse(body.slice(start, end + 1));
        } catch {
          /* fall through */
        }
      }
    }
    throw new Error('the reply is not valid JSON');
  }
}
