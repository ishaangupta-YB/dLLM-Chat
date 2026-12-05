// Tokeniser shared by indexing and querying. Case- and accent-insensitive,
// splits on anything that is not a letter or digit, turns CJK runs into
// character bigrams (no spaces to split on), drops a small English stopword
// list and applies a conservative plural stemmer to Latin words.

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const RUN = /[\p{L}\p{N}]+/gu;

export const STOPWORDS: ReadonlySet<string> = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its ' +
    'me my no nor not of on or our she so such than that the their them then there these they this those to too was we ' +
    'were what when where which while who whom why will with would you your'
  ).split(' '),
);

/** Strip plural endings from a lowercase ASCII word. Deliberately conservative. */
export function stem(word: string): string {
  if (!/^[a-z]+$/.test(word) || word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (/(?:sh|ch|x|z|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

/** Lowercase, compatibility-normalise and strip combining marks (é → e). */
export function foldText(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
}

function pushCjk(run: string, out: string[]) {
  const chars = Array.from(run);
  if (chars.length === 1) {
    out.push(chars[0]);
    return;
  }
  for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
}

export interface TokenizeOptions {
  /** Keep stopwords (used for phrase-like checks). Default false. */
  keepStopwords?: boolean;
}

export function tokenize(text: string, opts: TokenizeOptions = {}): string[] {
  const out: string[] = [];
  for (const m of foldText(text).matchAll(RUN)) {
    const run = m[0];
    if (!CJK.test(run)) {
      if (!opts.keepStopwords && STOPWORDS.has(run)) continue;
      out.push(stem(run));
      continue;
    }
    // Split a mixed run into CJK and non-CJK segments.
    let seg = '';
    let segCjk = false;
    for (const ch of run) {
      const isCjk = CJK.test(ch);
      if (seg && isCjk !== segCjk) {
        if (segCjk) pushCjk(seg, out);
        else if (opts.keepStopwords || !STOPWORDS.has(seg)) out.push(stem(seg));
        seg = '';
      }
      seg += ch;
      segCjk = isCjk;
    }
    if (seg) {
      if (segCjk) pushCjk(seg, out);
      else if (opts.keepStopwords || !STOPWORDS.has(seg)) out.push(stem(seg));
    }
  }
  return out;
}
