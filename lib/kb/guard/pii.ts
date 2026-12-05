// Local PII and secret redaction before egress (report §2 privacy ledger).
// Values are replaced with typed placeholders ([EMAIL_1], [CARD_1], ...) that
// are stable per value within a run and restored locally in model output, so
// offsets into the local canonical text still resolve. Regex only (no NER):
// emails, phone numbers, payment cards (Luhn-checked), IBANs (mod-97
// checked), US SSNs and common API-key formats.

export type PiiType = 'EMAIL' | 'PHONE' | 'CARD' | 'IBAN' | 'SSN' | 'APIKEY';

interface Rule {
  type: PiiType;
  re: RegExp;
  check?: (match: string) => boolean;
}

export function luhnValid(digits: string): boolean {
  const d = digits.replace(/\D/g, '');
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function ibanValid(raw: string): boolean {
  const s = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const digit of v) rem = (rem * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

const RULES: Rule[] = [
  // API keys and tokens first, so their digits are not taken for phone numbers.
  {
    type: 'APIKEY',
    re: /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|xox[abposr]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
  },
  { type: 'EMAIL', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { type: 'IBAN', re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g, check: ibanValid },
  { type: 'CARD', re: /\b(?:\d[ -]?){12,18}\d\b/g, check: luhnValid },
  { type: 'SSN', re: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g },
  {
    // International numbers in groups: +31 6 1234 5678, +44 20 7946 0958.
    type: 'PHONE',
    re: /(?<![\w+])\+\d{1,3}(?:[\s.-]?\(?\d{1,4}\)?){2,5}\b/g,
    check: (m) => {
      const digits = m.replace(/\D/g, '');
      return digits.length >= 9 && digits.length <= 15;
    },
  },
  {
    type: 'PHONE',
    re: /(?:(?<![\w+])\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|(?<![\w.])\d{2,4}[\s.-])\d{3,4}[\s.-]?\d{3,4}\b/g,
    check: (m) => {
      const digits = m.replace(/\D/g, '');
      return digits.length >= 9 && digits.length <= 15 && !/^(19|20)\d{2}[-.]\d{2}[-.]\d{2}$/.test(m.trim());
    },
  },
];

export interface RedactionResult {
  text: string;
  count: number;
  types: Partial<Record<PiiType, number>>;
}

/** Reversible, typed redaction with placeholders stable per value. */
export class PiiRedactor {
  private byValue = new Map<string, string>();
  private byPlaceholder = new Map<string, string>();
  private counters: Partial<Record<PiiType, number>> = {};
  readonly enabled: boolean;

  constructor(enabled = true) {
    this.enabled = enabled;
  }

  private placeholder(type: PiiType, value: string): string {
    const known = this.byValue.get(value);
    if (known) return known;
    const n = (this.counters[type] = (this.counters[type] ?? 0) + 1);
    const ph = `[${type}_${n}]`;
    this.byValue.set(value, ph);
    this.byPlaceholder.set(ph, value);
    return ph;
  }

  redact(text: string): RedactionResult {
    if (!this.enabled || !text) return { text, count: 0, types: {} };
    let out = text;
    let count = 0;
    const types: Partial<Record<PiiType, number>> = {};
    for (const rule of RULES) {
      out = out.replace(rule.re, (m) => {
        if (/^\[[A-Z]+_\d+\]$/.test(m)) return m;
        if (rule.check && !rule.check(m)) return m;
        count++;
        types[rule.type] = (types[rule.type] ?? 0) + 1;
        return this.placeholder(rule.type, m);
      });
    }
    return { text: out, count, types };
  }

  /** Re-insert original values for placeholders in model output (local only). */
  restore(text: string): string {
    if (!this.byPlaceholder.size || !text) return text;
    return text.replace(/\[(EMAIL|PHONE|CARD|IBAN|SSN|APIKEY)_\d+\]/g, (ph) => this.byPlaceholder.get(ph) ?? ph);
  }

  /** Restore placeholders inside any JSON-like value. */
  restoreDeep<T>(value: T): T {
    if (typeof value === 'string') return this.restore(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.restoreDeep(v)) as T;
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.restoreDeep(v);
      return out as T;
    }
    return value;
  }

  get size(): number {
    return this.byValue.size;
  }
}

/** True when the text contains anything the redactor would replace. */
export function containsPii(text: string): boolean {
  return new PiiRedactor(true).redact(text).count > 0;
}
