import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { guard, jsonError, readJson } from '@/lib/server/guard';
import { completeJson } from '@/lib/ai/model-client';
import { UpstreamError } from '@/lib/ai/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const BodySchema = z.object({
  user: z.string().min(1).max(4000),
  assistant: z.string().max(4000),
});

const PROMPT = `You name chat conversations. Given the user's first message and the start of the assistant's reply, write a short, specific title for the conversation.
Rules: 2 to 6 words, Title Case, no quotes, no trailing punctuation, no emojis, do not start with "Chat" or "Conversation". Use the user's language.`;

const TITLE_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string', description: '2 to 6 word title' } },
  required: ['title'],
  additionalProperties: false,
};

/**
 * Generates a conversation title with structured output through the provider
 * layer (Mercury primary, Cloudflare fallback; small "decision" model).
 */
export async function POST(req: NextRequest) {
  const blocked = guard(req, 'title', 30);
  if (blocked) return blocked;
  const raw = await readJson(req, 20_000);
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) return jsonError('Invalid request.', 400, 'bad_request');

  try {
    const r = await completeJson<{ title?: unknown }>(
      {
        role: 'decision',
        effort: 'instant',
        // Mercury needed 200 at "instant"; reasoning models pay reasoning tokens from this budget first.
        maxCompletionTokens: 512,
        messages: [
          { role: 'system', content: PROMPT },
          {
            role: 'user',
            content: `User message:\n"""\n${parsed.data.user}\n"""\n\nAssistant reply (start):\n"""\n${parsed.data.assistant}\n"""`,
          },
        ],
        signal: req.signal,
      },
      { name: 'conversation_title', schema: TITLE_SCHEMA },
    ).catch((err) => {
      // A reply that is not JSON is still usable as a plain title.
      if (err instanceof UpstreamError && err.code === 'invalid_json') return { json: { title: err.rawText ?? '' } };
      throw err;
    });
    let title = String(r.json.title ?? '').split('\n')[0];
    title = title
      .replace(/["“”'`]/g, '')
      .replace(/[.!?:;,]+$/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    if (!title) return jsonError('Empty title.', 502, 'empty');
    return NextResponse.json({ title }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    if (err instanceof UpstreamError) return jsonError(err.message, err.status, err.code);
    if ((err as Error)?.name === 'AbortError') return new Response(null, { status: 499 });
    return jsonError('Unexpected server error.', 500, 'internal');
  }
}
