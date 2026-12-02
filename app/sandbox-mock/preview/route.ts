import { mockPage } from '../page-html';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Stand-in for a code sandbox's dev-server preview (SANDBOX_MOCK=1 only). */
export function GET() {
  return mockPage(
    'Mock preview',
    `<main><h1>Mock preview</h1><p data-testid="mock-preview">Vite dev server (mock sandbox)</p><button type="button" onclick="this.textContent='Clicked'">Click me</button></main>`,
  );
}
