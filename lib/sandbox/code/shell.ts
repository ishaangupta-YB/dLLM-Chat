// Shell helpers for sandbox commands (pure). E2B's commands.run takes one
// string that bash executes, so every argument built from model text is
// single-quoted here. The model's command line is tokenized (quotes honoured)
// and shell operators are rejected outright: no pipes, redirects, command
// substitution, globs or chaining. The argv is then re-quoted.

/** POSIX single-quote one argument. */
export function shellQuote(arg: string): string {
  if (arg === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export const shellJoin = (argv: readonly string[]) => argv.map(shellQuote).join(' ');

export type TokenizeResult = { ok: true; argv: string[] } | { ok: false; error: string };

const MAX_COMMAND_CHARS = 2000;
/** Characters with shell meaning outside quotes. */
const OPERATORS = new Set([';', '&', '|', '<', '>', '`', '$', '(', ')', '{', '}', '*', '?', '[', ']', '!', '#', '~', '\\']);

/**
 * Split a command line into argv. Supports '...' and "..." quoting (no
 * escapes or expansion inside). Unquoted shell operators, newlines and NUL
 * are rejected so the result can only ever be a single simple command.
 */
export function tokenizeCommand(input: unknown): TokenizeResult {
  if (typeof input !== 'string') return { ok: false, error: 'command must be a string.' };
  const s = input.trim();
  if (!s) return { ok: false, error: 'command is empty.' };
  if (s.length > MAX_COMMAND_CHARS) return { ok: false, error: `command is longer than ${MAX_COMMAND_CHARS} characters.` };
  if (/[\0\r\n]/.test(s)) return { ok: false, error: 'command must be a single line.' };
  const argv: string[] = [];
  let cur = '';
  let has = false;
  let quote: "'" | '"' | null = null;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && (ch === '$' || ch === '`' || ch === '\\')) {
        return { ok: false, error: `"${ch}" is not allowed inside double quotes; use single quotes.` };
      } else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) argv.push(cur);
      cur = '';
      has = false;
      continue;
    }
    if (OPERATORS.has(ch)) {
      return {
        ok: false,
        error: `Shell operator "${ch}" is not supported. Run one simple command (no pipes, redirects, globs, variables or chaining); quote literal text.`,
      };
    }
    cur += ch;
    has = true;
  }
  if (quote) return { ok: false, error: 'Unterminated quote in command.' };
  if (has) argv.push(cur);
  if (!argv.length) return { ok: false, error: 'command is empty.' };
  return { ok: true, argv };
}

/** Strip ANSI escape sequences (colors, cursor moves) from tool output. */
export function stripAnsi(s: string): string {
  return s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[@-Z\\-_]/g, '');
}

/** Keep the last `max` characters (errors are at the end of build output). */
export function tail(s: string, max: number): string {
  return s.length > max ? `…[${s.length - max} earlier chars omitted]\n` + s.slice(-max) : s;
}
