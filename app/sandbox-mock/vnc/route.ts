import type { NextRequest } from 'next/server';
import { mockPage } from '../page-html';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Stand-in for the noVNC desktop stream (SANDBOX_MOCK=1 only). */
export function GET(req: NextRequest) {
  const viewOnly = req.nextUrl.searchParams.get('view_only') === 'true';
  return mockPage(
    'Mock desktop',
    `<main class="desk"><p data-testid="mock-vnc" data-view-only="${viewOnly ? 'true' : 'false'}">Mock desktop stream (${viewOnly ? 'view only' : 'interactive'})</p></main>`,
  );
}
