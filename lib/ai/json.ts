// Structured-output helpers. Every model's "strict" JSON is validated again
// here: Mercury's supported JSON-schema subset is undocumented and Workers AI
// can degrade to prompted JSON (see providers/openai-compatible.ts).
import { z } from 'zod';

/**
 * Parse JSON from model text. Accepts a bare object, one wrapped in a code
 * fence, or one surrounded by prose (first balanced {...} or [...]).
 */
export function parseModelJson(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    /* fall through */
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      /* fall through */
    }
  }
  const start = t.search(/[[{]/);
  if (start >= 0) {
    const open = t[start];
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    for (let i = start; i < t.length; i++) {
      const c = t[i];
      if (inString) {
        if (c === '\\') i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === open) depth++;
      else if (c === close && --depth === 0) return JSON.parse(t.slice(start, i + 1));
    }
  }
  throw new SyntaxError('The reply is not valid JSON.');
}

export type JsonValidator<T = unknown> = (value: unknown) => T;

/**
 * Validator from a JSON schema (zod's converter). If zod cannot convert the
 * schema (unsupported keywords), values pass unchecked: the upstream mode
 * still constrained them, and a false rejection would only cost a repair call.
 */
export function validatorFromJsonSchema(schema: Record<string, unknown>): JsonValidator {
  let zs: z.ZodType | null = null;
  try {
    zs = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch {
    zs = null;
  }
  return (value) => {
    if (!zs) return value;
    const r = zs.safeParse(value);
    if (r.success) return r.data;
    throw new Error(formatIssues(r.error));
  };
}

export function formatIssues(err: z.ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
    .join('; ');
}
