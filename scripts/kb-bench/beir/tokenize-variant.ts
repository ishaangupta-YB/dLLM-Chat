// Tokeniser variants for the BM25 ablation. Mode 'kb' reproduces
// lib/kb/index/tokenize.ts exactly (same fold, run regex, stopwords and
// plural stemmer); the others change one factor. Selected by setTokenizerMode().
import { STOPWORDS, foldText, stem as kbStem } from '@/lib/kb/index/tokenize';
import { porterStem } from './porter';

export type TokMode = 'kb' | 'nostop' | 'nostem' | 'porter' | 'lucene' | 'nostop-nostem';

/** Lucene EnglishAnalyzer.ENGLISH_STOP_WORDS_SET (33 words), used by Elasticsearch's `english` analyzer. */
const LUCENE_STOP = new Set(
  'a an and are as at be but by for if in into is it no not of on or such that the their then there these they this to was will with'.split(' '),
);

let mode: TokMode = 'kb';
export function setTokenizerMode(m: TokMode) {
  mode = m;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const RUN = /[\p{L}\p{N}]+/gu;

function stopped(w: string): boolean {
  if (mode === 'nostop' || mode === 'nostop-nostem') return false;
  if (mode === 'lucene') return LUCENE_STOP.has(w);
  return STOPWORDS.has(w);
}
function stemOf(w: string): string {
  if (mode === 'nostem' || mode === 'nostop-nostem') return w;
  if (mode === 'porter' || mode === 'lucene') return /^[a-z]+$/.test(w) ? porterStem(w) : w;
  return kbStem(w);
}
function pushCjk(run: string, out: string[]) {
  const chars = Array.from(run);
  if (chars.length === 1) {
    out.push(chars[0]);
    return;
  }
  for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
}

export function tokenize(text: string, opts: { keepStopwords?: boolean } = {}): string[] {
  let src = foldText(text);
  // Lucene's english_possessive filter strips a trailing 's before the split.
  if (mode === 'lucene') src = src.replace(/['’]s\b/g, '');
  const out: string[] = [];
  for (const m of src.matchAll(RUN)) {
    const run = m[0];
    if (!CJK.test(run)) {
      if (!opts.keepStopwords && stopped(run)) continue;
      out.push(stemOf(run));
      continue;
    }
    let seg = '';
    let segCjk = false;
    for (const ch of run) {
      const isCjk = CJK.test(ch);
      if (seg && isCjk !== segCjk) {
        if (segCjk) pushCjk(seg, out);
        else if (opts.keepStopwords || !stopped(seg)) out.push(stemOf(seg));
        seg = '';
      }
      seg += ch;
      segCjk = isCjk;
    }
    if (seg) {
      if (segCjk) pushCjk(seg, out);
      else if (opts.keepStopwords || !stopped(seg)) out.push(stemOf(seg));
    }
  }
  return out;
}
