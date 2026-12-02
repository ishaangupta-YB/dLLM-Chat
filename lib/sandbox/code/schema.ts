import 'server-only';
// Request body of POST /api/code with engine:'vite'. The HTML engine keeps
// its own schema in app/api/code/route.ts (unchanged).
import { z } from 'zod';
import { CHAT_MODEL_IDS } from '@/lib/models';
import { ToolConfigSchema } from '@/lib/agent/schema';
import { SandboxIdSchema, TokenSchema } from '@/lib/sandbox/types';
import { validateSandboxFiles } from './paths';

const MAX_MESSAGES = 60;
const MAX_CONTENT_CHARS = 100_000;
export const MAX_RESUME_APPROVALS = 4;

export const ViteFilesSchema = z.record(z.string(), z.string()).superRefine((files, ctx) => {
  const r = validateSandboxFiles(files);
  if (!r.ok) ctx.addIssue({ code: 'custom', message: r.error });
});

export const ResumeSchema = z.object({
  approvals: z
    .array(z.object({ token: z.string().min(1).max(12_000), approved: z.boolean() }))
    .min(1)
    .max(MAX_RESUME_APPROVALS),
});

export const ViteBodySchema = z
  .object({
    engine: z.literal('vite'),
    messages: z
      .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(MAX_CONTENT_CHARS) }))
      .max(MAX_MESSAGES),
    model: z.enum(CHAT_MODEL_IDS as [string, ...string[]]),
    reasoningEffort: z.enum(['instant', 'low', 'medium', 'high']),
    files: ViteFilesSchema,
    tools: ToolConfigSchema,
    conversationId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
    /** Client nonce: idempotency key when a sandbox has to be created. */
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
    resume: ResumeSchema.optional(),
    sandboxes: z.object({ code: z.object({ id: SandboxIdSchema, token: TokenSchema }).optional() }).optional(),
    /** Connect or create the sandbox and sync files only (Restore button); no model call. */
    syncOnly: z.boolean().optional(),
  })
  .superRefine((b, ctx) => {
    if (b.syncOnly) return;
    if (!b.messages.length) ctx.addIssue({ code: 'custom', message: 'At least one message is required.' });
    else if (b.messages[b.messages.length - 1].role !== 'user') {
      ctx.addIssue({ code: 'custom', message: 'The last message must come from the user.' });
    }
  });

export type ViteBody = z.infer<typeof ViteBodySchema>;
