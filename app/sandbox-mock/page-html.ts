import 'server-only';
import { isMockEnabled } from '@/lib/sandbox/mock';

/** Small static HTML page, frameable by this origin only. 404 unless SANDBOX_MOCK=1. */
export function mockPage(title: string, body: string): Response {
  if (!isMockEnabled()) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;font:14px system-ui,sans-serif;background:#f6f6f8;color:#222}main{padding:24px}.desk{background:#2b3a4a;color:#fff;min-height:100vh}</style></head><body>${body}</body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'self'",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
