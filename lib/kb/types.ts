// Core types for the in-browser knowledge base (KB). Everything the agent
// reads, searches or cites is addressed by a Span: UTF-16 offsets into one
// canonical text per document (`CanonDoc.text`), so `text.slice(start, end)`
// is always the exact cited passage. Locators (page, slide, sheet, bbox) are
// derived from spans, never the other way round.
// Design: reports/Browser knowledge base agent.md §2.

export type DocId = string;

/** Half-open range [start, end) of UTF-16 code units in a document's canonical text. */
export interface Span {
  docId: DocId;
  start: number;
  end: number;
}

export type BlockKind = 'heading' | 'paragraph' | 'list' | 'table' | 'code' | 'quote' | 'caption' | 'note' | 'other';

/** Bounding box in page coordinates: [x0, y0, x1, y1], origin top-left, PDF points. */
export type BBox = [number, number, number, number];

/** Where a passage lives in the original file. Only the fields that apply to the format are set. */
export interface Locator {
  /** 1-based PDF page (first page of the span). */
  page?: number;
  /** Last page when a span crosses pages. */
  pageEnd?: number;
  /** 1-based slide number (PPTX). */
  slide?: number;
  /** Sheet name and A1 range (XLSX / CSV). */
  sheet?: string;
  range?: string;
  /** 1-based first line (plain text / Markdown / code). */
  line?: number;
  /** Heading trail, outermost first. */
  headingPath?: string[];
  /** Boxes on `page` covering the span, when the parser produced them. */
  bboxes?: BBox[];
}

/** A parser's output unit, before offsets are assigned. */
export interface BlockInput {
  kind: BlockKind;
  /** Markdown/plain text of the block. Empty blocks are dropped. */
  text: string;
  /** Heading level (1-6) for `kind: 'heading'`. */
  level?: number;
  page?: number;
  slide?: number;
  sheet?: string;
  range?: string;
  line?: number;
  bbox?: BBox;
}

/** A block placed in the canonical text. */
export interface Block extends BlockInput {
  id: string;
  docId: DocId;
  /** Position of the block in the document (0-based). */
  index: number;
  start: number;
  end: number;
  /** Heading trail in force at this block (including itself for headings). */
  headingPath: string[];
}

export interface CanonDoc {
  docId: DocId;
  /** NFC-normalised concatenation of block texts separated by blank lines. */
  text: string;
  blocks: Block[];
}

/** A retrieval unit: a run of whole blocks, or a window inside one long block. */
export interface Chunk extends Span {
  id: string;
  /** Index of the first and last block the chunk touches (inclusive). */
  blockFrom: number;
  blockTo: number;
  headingPath: string[];
}

/** A search or grep result. */
export interface Hit extends Span {
  score: number;
  chunkId?: string;
}
