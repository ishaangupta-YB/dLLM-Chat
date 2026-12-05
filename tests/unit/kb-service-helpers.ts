// Test helpers for the KB service: an in-memory KbStore implementing the
// contract (WS-B's createMemoryStore replaces it once it lands) and a small
// fixture corpus with headings, pages, slides, sheets and plain text.
import { buildCanon } from '@/lib/kb/canon';
import { PIPELINE_VERSION, type KbCollection, type KbDocRecord, type KbStore } from '@/lib/kb/contracts';
import type { BlockInput, CanonDoc, DocId } from '@/lib/kb/types';

export interface TestStore extends KbStore {
  segments: Map<string, ArrayBuffer | string>;
  calls: Record<string, number>;
}

export function createTestStore(): TestStore {
  const collections = new Map<string, KbCollection>();
  const docs = new Map<DocId, KbDocRecord>();
  const canons = new Map<DocId, CanonDoc>();
  const originals = new Map<DocId, Blob>();
  const segments = new Map<string, ArrayBuffer | string>();
  const calls: Record<string, number> = {};
  const count = (k: string) => (calls[k] = (calls[k] ?? 0) + 1);
  const clone = <T>(x: T): T => structuredClone(x);
  return {
    segments,
    calls,
    async listCollections() {
      return [...collections.values()].map(clone);
    },
    async putCollection(c) {
      collections.set(c.id, clone(c));
    },
    async deleteCollection(id) {
      collections.delete(id);
      for (const d of [...docs.values()]) if (d.collectionId === id) await this.deleteDoc(d.id);
    },
    async listDocs(collectionId) {
      count('listDocs');
      return [...docs.values()].filter((d) => !collectionId || d.collectionId === collectionId).map(clone);
    },
    async getDoc(id) {
      const d = docs.get(id);
      return d && clone(d);
    },
    async putDoc(d) {
      docs.set(d.id, clone(d));
    },
    async deleteDoc(id) {
      docs.delete(id);
      canons.delete(id);
      originals.delete(id);
      for (const k of [...segments.keys()]) if (k.endsWith(`:${id}`)) segments.delete(k);
    },
    async findBySha(collectionId, sha256) {
      return [...docs.values()].find((d) => d.collectionId === collectionId && d.sha256 === sha256);
    },
    async putOriginal(id, bytes) {
      originals.set(id, bytes);
    },
    async getOriginal(id) {
      return originals.get(id);
    },
    async putCanon(doc) {
      count('putCanon');
      canons.set(doc.docId, clone(doc));
    },
    async getCanon(id) {
      count('getCanon');
      const c = canons.get(id);
      return c && clone(c);
    },
    async putSegment(name, data) {
      count('putSegment');
      segments.set(name, typeof data === 'string' ? data : data.slice(0));
    },
    async getSegment(name) {
      count('getSegment');
      const s = segments.get(name);
      return typeof s === 'string' || s === undefined ? s : s.slice(0);
    },
    async deleteSegment(name) {
      segments.delete(name);
    },
  };
}

export interface FixtureDoc {
  id: DocId;
  name: string;
  collectionId?: string;
  format?: KbDocRecord['format'];
  title?: string;
  summary?: string;
  status?: KbDocRecord['status'];
  blocks: BlockInput[];
}

export async function addDoc(store: KbStore, f: FixtureDoc): Promise<CanonDoc> {
  const canon = buildCanon(f.id, f.blocks);
  await store.putCanon(canon);
  await store.putDoc({
    id: f.id,
    collectionId: f.collectionId ?? 'c1',
    name: f.name,
    mime: 'application/octet-stream',
    format: f.format ?? 'text',
    bytes: canon.text.length,
    sha256: `sha-${f.id}-${canon.text.length}`,
    createdAt: 1,
    updatedAt: 1,
    status: f.status ?? 'ready',
    chars: canon.text.length,
    pipelineVersion: PIPELINE_VERSION,
    pages: f.blocks.some((b) => b.page != null) ? Math.max(...f.blocks.map((b) => b.page ?? 0)) : undefined,
    title: f.title,
    summary: f.summary,
  });
  return canon;
}

const para = (n: number, topic: string) =>
  `${topic} paragraph ${n}. ` + 'The committee reviewed figures and discussed the plan in detail. '.repeat(3);

export const FIXTURES: FixtureDoc[] = [
  {
    id: 'report',
    name: 'Annual Report 2025.pdf',
    format: 'pdf',
    title: 'Annual Report',
    summary: 'Revenue, risks and outlook for fiscal 2025.',
    blocks: [
      { kind: 'heading', level: 1, text: '# Annual Report', page: 1 },
      { kind: 'paragraph', text: 'Revenue grew 12% to $4.2M in 2025, driven by subscription sales.', page: 1, bbox: [72, 100, 520, 120] },
      { kind: 'heading', level: 2, text: '## Risks', page: 2 },
      { kind: 'paragraph', text: 'Supply chain delays persisted through the third quarter.', page: 2 },
      { kind: 'heading', level: 3, text: '### Currency', page: 2 },
      { kind: 'paragraph', text: 'Exchange rate swings reduced margins in Europe.', page: 2 },
      { kind: 'heading', level: 2, text: '## Outlook', page: 3 },
      { kind: 'paragraph', text: 'We expect margins to improve as freight costs normalise.', page: 3 },
      { kind: 'paragraph', text: 'Hiring will focus on engineering and support.', page: 4 },
    ],
  },
  {
    id: 'deck',
    name: 'Product roadmap.pptx',
    format: 'pptx',
    blocks: [
      { kind: 'paragraph', text: 'Roadmap 2026', slide: 1 },
      { kind: 'paragraph', text: 'Launch the mobile app in spring.', slide: 1 },
      { kind: 'paragraph', text: 'Pricing', slide: 2 },
      { kind: 'list', text: '- Team plan at $12 per seat\n- Enterprise plan with SSO', slide: 2 },
      { kind: 'paragraph', text: 'Risks: supply chain for hardware dongles.', slide: 3 },
    ],
  },
  {
    id: 'notes',
    name: 'meeting-notes.md',
    format: 'markdown',
    collectionId: 'c2',
    blocks: [
      { kind: 'heading', level: 1, text: '# Weekly sync', line: 1 },
      { kind: 'paragraph', text: 'Invoice INV-2041 was paid late; INV-2042 is pending.', line: 3 },
      { kind: 'heading', level: 2, text: '## Action items', line: 5 },
      { kind: 'list', text: '- Alice: chase INV-2042\n- Bob: draft the pricing FAQ', line: 7 },
    ],
  },
  {
    id: 'long',
    name: 'handbook.txt',
    format: 'text',
    blocks: Array.from({ length: 30 }, (_, i) => ({ kind: 'paragraph' as const, text: para(i, i % 2 ? 'Holiday policy' : 'Expense policy') })),
  },
];

export async function seedFixtures(store: KbStore, docs: FixtureDoc[] = FIXTURES): Promise<Map<DocId, CanonDoc>> {
  const out = new Map<DocId, CanonDoc>();
  for (const f of docs) out.set(f.id, await addDoc(store, f));
  return out;
}
