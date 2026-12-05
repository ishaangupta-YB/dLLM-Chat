'use client';

// UI state of the knowledge base: the library (collections, docs, ingest
// progress, storage), the document viewer and the KB panels. Not persisted:
// the KbStore (IndexedDB) is the source of truth and `refresh()` reloads it.
import { create } from 'zustand';
import { nanoid } from 'nanoid';
import { toast } from 'sonner';
import { deleteDoc as clientDeleteDoc, getKbClient, ingestFiles, resumeIngest, watchEmbedProgress, type EmbedProgress } from './client';
import type { DocId, EgressMode, IngestProgress, KbCitation, KbCollection, KbDocRecord } from './contracts';

export interface ViewerState {
  docId: DocId;
  docName: string;
  /** Citations the viewer can step through (prev/next), in display order. */
  citations: KbCitation[];
  /** Index into `citations` of the highlighted one (-1 = none, e.g. opened from the library). */
  index: number;
}

export interface StorageInfo {
  usage: number;
  quota: number;
}

interface KbUiState {
  collections: KbCollection[];
  docs: KbDocRecord[];
  /** Live ingest progress by doc id (cleared when the doc reaches a terminal status). */
  progress: Record<string, IngestProgress>;
  /** Files being read/sent to the worker before they have a doc id. */
  uploading: number;
  loaded: boolean;
  loadError?: string;
  storage?: StorageInfo;
  /** Embedding (semantic search) progress from the KB worker. */
  embed?: EmbedProgress;
  /** navigator.storage.persisted(): null = unknown or unsupported. */
  persisted: boolean | null;

  libraryOpen: boolean;
  /** Collection to show expanded when the library opens. */
  libraryCollectionId?: string;
  viewer: ViewerState | null;

  refresh: () => Promise<void>;
  openLibrary: (collectionId?: string) => void;
  setLibraryOpen: (open: boolean) => void;
  createCollection: (name: string, egressMode?: EgressMode) => Promise<KbCollection | null>;
  renameCollection: (id: string, name: string) => Promise<void>;
  setEgressMode: (id: string, mode: EgressMode) => Promise<void>;
  deleteCollection: (id: string) => Promise<void>;
  upload: (collectionId: string, files: File[]) => Promise<KbDocRecord[]>;
  deleteDoc: (id: DocId) => Promise<void>;
  refreshStorage: () => Promise<void>;
  requestPersist: () => Promise<boolean>;
  openViewer: (v: ViewerState) => void;
  stepViewer: (delta: number) => void;
  closeViewer: () => void;
}

const TERMINAL = new Set(['ready', 'error']);
let viewerReturnFocus: HTMLElement | null = null;

/** The element focused when the viewer opened (once; cleared on read). */
export function takeViewerReturnFocus(): HTMLElement | null {
  const el = viewerReturnFocus;
  viewerReturnFocus = null;
  return el;
}
let resumed = false;
let watchingEmbed = false;

function sortCollections(list: KbCollection[]) {
  return list.slice().sort((a, b) => a.createdAt - b.createdAt);
}

function errMessage(err: unknown, fallback: string) {
  return err instanceof Error && err.message ? err.message : fallback;
}

export const useKbUiStore = create<KbUiState>()((set, get) => {
  const onProgress = (p: IngestProgress) => {
    set((s) => {
      const progress = { ...s.progress };
      if (TERMINAL.has(p.status)) delete progress[p.docId];
      else progress[p.docId] = p;
      const docs = s.docs.map((d) => (d.id === p.docId ? { ...d, status: p.status } : d));
      return { progress, docs };
    });
    // A new doc id appeared (first progress event): load its record.
    if (!get().docs.some((d) => d.id === p.docId)) void get().refresh();
  };

  return {
    collections: [],
    docs: [],
    progress: {},
    uploading: 0,
    loaded: false,
    persisted: null,
    libraryOpen: false,
    viewer: null,

    refresh: async () => {
      const kb = getKbClient();
      if (!kb) return;
      try {
        const [collections, docs] = await Promise.all([kb.store.listCollections(), kb.store.listDocs()]);
        set({ collections: sortCollections(collections), docs, loaded: true, loadError: undefined });
        if (!watchingEmbed && docs.some((d) => d.status === 'ready' || d.status === 'embedding')) {
          watchingEmbed = true;
          watchEmbedProgress((embed) => set({ embed }));
        }
        // Finish ingestion a reload interrupted (once per page load).
        if (!resumed && docs.some((d) => !TERMINAL.has(d.status))) {
          resumed = true;
          void resumeIngest(onProgress)
            .then(() => get().refresh())
            .catch((err) => console.warn('[kb] resume failed', err));
        }
      } catch (err) {
        set({ loaded: true, loadError: errMessage(err, 'Could not open the knowledge base.') });
      }
    },

    openLibrary: (collectionId) => {
      set({ libraryOpen: true, libraryCollectionId: collectionId });
      void get().refresh();
      void get().refreshStorage();
    },
    setLibraryOpen: (open) => set({ libraryOpen: open }),

    createCollection: async (name, egressMode = 'snippets') => {
      const kb = getKbClient();
      const clean = name.trim().replace(/\s+/g, ' ').slice(0, 80);
      if (!kb || !clean) return null;
      const t = Date.now();
      const c: KbCollection = { id: `col_${nanoid(10)}`, name: clean, createdAt: t, updatedAt: t, egressMode };
      try {
        await kb.store.putCollection(c);
        set((s) => ({ collections: sortCollections([...s.collections.filter((x) => x.id !== c.id), c]) }));
        return c;
      } catch (err) {
        toast.error(errMessage(err, 'Could not create the collection.'));
        return null;
      }
    },

    renameCollection: async (id, name) => {
      const kb = getKbClient();
      const c = get().collections.find((x) => x.id === id);
      const clean = name.trim().replace(/\s+/g, ' ').slice(0, 80);
      if (!kb || !c || !clean || clean === c.name) return;
      const next = { ...c, name: clean, updatedAt: Date.now() };
      set((s) => ({ collections: s.collections.map((x) => (x.id === id ? next : x)) }));
      await kb.store.putCollection(next).catch((err) => toast.error(errMessage(err, 'Could not rename the collection.')));
    },

    setEgressMode: async (id, mode) => {
      const kb = getKbClient();
      const c = get().collections.find((x) => x.id === id);
      if (!kb || !c || c.egressMode === mode) return;
      const next = { ...c, egressMode: mode, updatedAt: Date.now() };
      set((s) => ({ collections: s.collections.map((x) => (x.id === id ? next : x)) }));
      await kb.store.putCollection(next).catch((err) => toast.error(errMessage(err, 'Could not save the setting.')));
    },

    deleteCollection: async (id) => {
      const kb = getKbClient();
      if (!kb) return;
      const docs = get().docs.filter((d) => d.collectionId === id);
      try {
        for (const d of docs) await clientDeleteDoc(d.id);
        await kb.store.deleteCollection(id);
      } catch (err) {
        toast.error(errMessage(err, 'Could not delete the collection.'));
      }
      set((s) => ({
        collections: s.collections.filter((c) => c.id !== id),
        docs: s.docs.filter((d) => d.collectionId !== id),
        viewer: s.viewer && docs.some((d) => d.id === s.viewer?.docId) ? null : s.viewer,
      }));
      void get().refreshStorage();
    },

    upload: async (collectionId, files) => {
      if (!files.length) return [];
      set((s) => ({ uploading: s.uploading + files.length }));
      try {
        const records = await ingestFiles(files, collectionId, onProgress);
        set((s) => {
          const ids = new Set(records.map((r) => r.id));
          const progress = { ...s.progress };
          for (const r of records) if (TERMINAL.has(r.status)) delete progress[r.id];
          return { docs: [...s.docs.filter((d) => !ids.has(d.id)), ...records], progress };
        });
        const failed = records.filter((r) => r.status === 'error');
        if (failed.length) toast.error(`Could not read ${failed.map((f) => f.name).join(', ')}${failed[0].error ? `: ${failed[0].error}` : ''}`);
        void get().refresh();
        void get().refreshStorage();
        return records;
      } catch (err) {
        toast.error(errMessage(err, 'Could not add the files.'));
        return [];
      } finally {
        set((s) => ({ uploading: Math.max(0, s.uploading - files.length) }));
      }
    },

    deleteDoc: async (id) => {
      try {
        await clientDeleteDoc(id);
      } catch (err) {
        toast.error(errMessage(err, 'Could not delete the document.'));
        return;
      }
      set((s) => {
        const progress = { ...s.progress };
        delete progress[id];
        return { docs: s.docs.filter((d) => d.id !== id), progress, viewer: s.viewer?.docId === id ? null : s.viewer };
      });
      void get().refreshStorage();
    },

    refreshStorage: async () => {
      const st = typeof navigator !== 'undefined' ? navigator.storage : undefined;
      if (!st?.estimate) return;
      try {
        const [est, persisted] = await Promise.all([st.estimate(), st.persisted ? st.persisted() : Promise.resolve(null)]);
        set({ storage: { usage: est.usage ?? 0, quota: est.quota ?? 0 }, persisted });
      } catch {
        /* unsupported (e.g. private mode) */
      }
    },

    requestPersist: async () => {
      const st = typeof navigator !== 'undefined' ? navigator.storage : undefined;
      if (!st?.persist) {
        toast.message('This browser cannot pin storage. Data stays until the browser needs the space.');
        return false;
      }
      const ok = await st.persist().catch(() => false);
      set({ persisted: ok });
      if (ok) toast.success('Your knowledge base will stay on this device until you delete it.');
      else toast.message('The browser declined for now. It usually allows this once you use the site more, or after you bookmark it.');
      return ok;
    },

    openViewer: (v) => {
      // Remember what opened the viewer (a chip) so closing it can give focus back.
      if (!get().viewer && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        viewerReturnFocus = document.activeElement;
      }
      set({ viewer: v });
    },
    stepViewer: (delta) =>
      set((s) => {
        if (!s.viewer || !s.viewer.citations.length) return s;
        const n = s.viewer.citations.length;
        const index = (((s.viewer.index < 0 ? 0 : s.viewer.index + delta) % n) + n) % n;
        const c = s.viewer.citations[index];
        return { viewer: { ...s.viewer, index, docId: c.docId, docName: c.docName } };
      }),
    closeViewer: () => set({ viewer: null }),
  };
});

/** Collections in the given ids that still exist (scope chips skip deleted ones). */
export function collectionsByIds(collections: KbCollection[], ids: string[] | undefined): KbCollection[] {
  if (!ids?.length) return [];
  return ids.map((id) => collections.find((c) => c.id === id)).filter((c): c is KbCollection => !!c);
}

/** Strictest egress mode among the scoped collections (local < snippets < deep). */
export function strictestEgress(collections: KbCollection[]): EgressMode {
  if (!collections.length || collections.some((c) => c.egressMode === 'local')) return collections.length ? 'local' : 'snippets';
  if (collections.some((c) => c.egressMode === 'snippets')) return 'snippets';
  return 'deep';
}
