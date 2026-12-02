// Remote MCP server: the dLLM cloud browser (see lib/mcp-server/protocol.ts).
// Connect with: URL https://<host>/api/mcp, header Authorization: Bearer <key>.
import type { NextRequest } from 'next/server';
import { closeSession, runTask, screenshot } from '@/lib/mcp-server/browser';
import { handleNotAllowed, handleOptions, handlePost } from '@/lib/mcp-server/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// A browser task stops itself at ~230 s; this leaves room for the response.
export const maxDuration = 300;

export function POST(req: NextRequest) {
  return handlePost(req, { runTask, screenshot, closeSession });
}

export function OPTIONS(req: NextRequest) {
  return handleOptions(req);
}

export function GET() {
  return handleNotAllowed();
}

export function DELETE() {
  return handleNotAllowed();
}
