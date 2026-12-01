// Command output -> `log` protocol events, capped per event (LOG_EVENT_MAX_CHARS)
// and per run (LOG_EVENTS_MAX). Output is buffered and flushed on a timer or
// when a chunk is full, so chatty commands do not burn the run's event budget.
import { LOG_EVENT_MAX_CHARS, LOG_EVENTS_MAX, type ChatStreamEvent } from '@/lib/chat/protocol';
import { stripAnsi } from './shell';

/** Shared across all tools of one request. */
export interface LogBudget {
  sent: number;
  /** A "log limit reached" notice was sent. */
  capped?: boolean;
}

export const newLogBudget = (): LogBudget => ({ sent: 0 });

type Emit = (e: ChatStreamEvent) => void;
type Stream = 'stdout' | 'stderr';

/** Emit `text` as one or more log events within the budget. */
export function emitLog(budget: LogBudget, emit: Emit, stream: Stream, text: string): void {
  let s = stripAnsi(text);
  while (s.length) {
    if (budget.sent >= LOG_EVENTS_MAX - 1) {
      if (!budget.capped) {
        budget.capped = true;
        budget.sent++;
        emit({ t: 'log', stream: 'stderr', v: `[log limit of ${LOG_EVENTS_MAX} events reached for this run; output truncated]\n` });
      }
      return;
    }
    const chunk = s.slice(0, LOG_EVENT_MAX_CHARS);
    s = s.slice(chunk.length);
    budget.sent++;
    emit({ t: 'log', stream, v: chunk });
  }
}

export interface LogStreamer {
  push: (stream: Stream, data: string) => void;
  /** Flush everything buffered and stop the timer. */
  close: () => void;
}

/** Buffers live command output; flushes every `intervalMs` or when a full chunk is ready. */
export function createLogStreamer(budget: LogBudget, emit: Emit, intervalMs = 400): LogStreamer {
  const buf: Record<Stream, string> = { stdout: '', stderr: '' };
  const flush = (stream: Stream, all: boolean) => {
    const b = buf[stream];
    if (!b) return;
    const cut = all ? b.length : Math.floor(b.length / LOG_EVENT_MAX_CHARS) * LOG_EVENT_MAX_CHARS;
    if (!cut) return;
    buf[stream] = b.slice(cut);
    emitLog(budget, emit, stream, b.slice(0, cut));
  };
  const timer = setInterval(() => {
    flush('stdout', true);
    flush('stderr', true);
  }, intervalMs);
  return {
    push(stream, data) {
      buf[stream] += data;
      if (buf[stream].length >= LOG_EVENT_MAX_CHARS) flush(stream, false);
    },
    close() {
      clearInterval(timer);
      flush('stdout', true);
      flush('stderr', true);
    },
  };
}
