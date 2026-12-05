// Ingestion entry points (WS-B). The worker is ingest.worker.ts.
export { ingestFile, resumePending, reingestDoc, sha256Hex, newDocId, IngestError, MAX_INGEST_BYTES, RESUMABLE_STATUSES, type IngestOptions } from './pipeline';
export { createIngestApi, withWriterLock, KB_WRITER_LOCK } from './api';
export { detectFormat, parserFor, PARSERS, type DocFormat, type FormatDecision } from './router';
export { configureOcr, getOcrConfig, ocrConfigFromEnv, OcrUnavailableError, type OcrConfig } from './ocr';
export type { PageInfo } from './pdf';
