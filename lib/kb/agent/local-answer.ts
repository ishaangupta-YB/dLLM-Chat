// Local-only egress mode (report §2 privacy ledger): no model calls at all.
// The answer is composed of extractive quotes from BM25 and grep hits, each
// cited, so it is verifiable by alignment alone.
import type { DocSummary, KbHit, KbService } from '../contracts';
import type { CitationRegistry } from '../cite/registry';
import { extractKeywords, g8Local } from '../decide/local-rules';

export interface LocalAnswer {
  /** Markdown with [cN] tokens; empty when nothing matched. */
  answer: string;
  found: boolean;
  hits: KbHit[];
}

export async function localExtractiveAnswer(o: {
  question: string;
  service: KbService;
  docs: readonly DocSummary[];
  registry: CitationRegistry;
  maxQuotes?: number;
}): Promise<LocalAnswer> {
  const docIds = o.docs.map((d) => d.docId);
  const names = new Map(o.docs.map((d) => [d.docId, d.name]));
  const hits: KbHit[] = [...(await o.service.bm25(o.question, { docs: docIds, k: 8 }))];
  // Exact strings (quoted phrases, ids, numbers) get a literal grep too.
  for (const kw of extractKeywords(o.question).filter((k) => /\d|^[A-Z]{2,}|\s/.test(k)).slice(0, 3)) {
    for (const h of await o.service.grep(kw, { docs: docIds, literal: true, window: 300, limit: 5 })) hits.push(h);
  }
  const picks: { docId: string; start: number; end: number; text: string; score: number }[] = [];
  for (const h of hits) {
    for (const s of g8Local(o.question, h.text, 1)) {
      // h.text may include grep context before the match; locate it in the canon to get exact offsets.
      const start = h.source === 'grep' ? await locateInDoc(o.service, h, s.text) : h.start + s.start;
      if (start < 0) continue;
      picks.push({ docId: h.docId, start, end: start + s.text.length, text: s.text, score: s.score + h.score * 1e-3 });
    }
  }
  const seen = new Set<string>();
  const best = picks
    .sort((a, b) => b.score - a.score)
    .filter((p) => {
      const k = `${p.docId}:${p.start}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, o.maxQuotes ?? 3);
  if (!best.length || best[0].score < 0.34) return { answer: '', found: false, hits };
  const lines: string[] = [];
  for (const b of best) {
    const locator = await o.service.locate({ docId: b.docId, start: b.start, end: b.end }).catch(() => ({}));
    const c = o.registry.issue({ docId: b.docId, docName: names.get(b.docId) ?? b.docId, start: b.start, end: b.end, quote: b.text, locator, tier: 'exact', agent: 'local', turn: 0 });
    lines.push(`- “${b.text}” [${c.token}]`);
  }
  return { answer: `From your documents (local-only mode: quoted, not generated):\n\n${lines.join('\n')}`, found: true, hits };
}

async function locateInDoc(service: KbService, h: KbHit, sentence: string): Promise<number> {
  const canon = await service.canon(h.docId);
  if (!canon) return -1;
  const from = Math.max(0, h.start - 1500);
  const at = canon.text.indexOf(sentence, from);
  return at >= 0 && at < h.end + 1500 ? at : -1;
}
