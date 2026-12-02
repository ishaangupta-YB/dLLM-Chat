'use client';

// Live "what is the agent doing right now" state for a running turn. Not
// persisted: it only exists while a request is streaming. The reducer is pure
// so it can be unit tested; the store keeps one activity per conversation.
import { create } from 'zustand';
import type { ChatStreamEvent } from '@/lib/chat/protocol';

export type ActivityPhase = 'connecting' | 'sandbox' | 'thinking' | 'tools' | 'writing' | 'waiting';

export interface RunningTool {
  id: string;
  name: string;
  label: string;
}

export interface Activity {
  messageId: string;
  phase: ActivityPhase;
  /** Short present-tense description, e.g. "Writing src/App.tsx". */
  label: string;
  /** Current model step (0 before the first). */
  step: number;
  startedAt: number;
  /** When the current phase began (drives the per-phase timer). */
  since: number;
  running: RunningTool[];
  toolsDone: number;
}

const VERBS: Record<string, string> = {
  write_file: 'Writing',
  edit_file: 'Editing',
  read_file: 'Reading',
  delete_file: 'Deleting',
};

const FIXED: Record<string, string> = {
  list_files: 'Looking through the project',
  install_packages: 'Installing packages',
  check: 'Type-checking and linting',
  dev_logs: 'Reading dev server logs',
  gradle_build: 'Building the app with Gradle',
  run_app: 'Installing and launching on Android',
  android_ui: 'Reading the Android screen',
  android_tap: 'Tapping on the device',
  android_type: 'Typing on the device',
  android_key: 'Pressing a device key',
  logcat: 'Reading device logs',
  web_search: 'Searching the web',
  fetch_url: 'Reading a web page',
  browse: 'Browsing the web',
  computer: 'Using the computer',
};

function argPath(args: string): string | undefined {
  try {
    const a = JSON.parse(args) as { path?: unknown; command?: unknown };
    if (typeof a.path === 'string') return a.path;
    if (typeof a.command === 'string') return a.command.slice(0, 60);
  } catch {
    /* ignore */
  }
  return undefined;
}

/** Present-tense label for one tool call. */
export function toolActivityLabel(name: string, args: string, serverLabel?: string): string {
  const verb = VERBS[name];
  const path = argPath(args);
  if (verb && path) return `${verb} ${path}`;
  if (name === 'run_command' && path) return `Running ${path}`;
  if (FIXED[name]) return FIXED[name];
  if (serverLabel) return serverLabel;
  return name.replace(/_/g, ' ');
}

/** Label for several tools running at once ("Reading 8 files"). */
export function runningLabel(running: RunningTool[]): string {
  if (!running.length) return '';
  if (running.length === 1) return running[0].label;
  const names = new Set(running.map((r) => r.name));
  if (names.size === 1) {
    const name = running[0].name;
    const verb = VERBS[name];
    if (verb) return `${verb} ${running.length} files`;
    return `${running[0].label} (${running.length} at once)`;
  }
  return `${running[0].label} +${running.length - 1} more`;
}

export function startActivity(messageId: string, now = Date.now()): Activity {
  return { messageId, phase: 'connecting', label: 'Starting', step: 0, startedAt: now, since: now, running: [], toolsDone: 0 };
}

const phase = (a: Activity, p: ActivityPhase, label: string, now: number): Activity =>
  a.phase === p && a.label === label ? a : { ...a, phase: p, label, since: a.phase === p ? a.since : now };

/** Pure reducer: next activity after a stream event. */
export function reduceActivity(a: Activity, e: ChatStreamEvent, now = Date.now()): Activity {
  switch (e.t) {
    case 'step': {
      const next = { ...a, step: e.step };
      return phase(next, 'thinking', e.step > 1 ? 'Reviewing results and planning the next step' : 'Thinking', now);
    }
    case 'text':
    case 'frame':
      if (a.running.length) return a;
      return phase(a, 'writing', 'Writing', now);
    case 'tool_start': {
      const running = [...a.running.filter((r) => r.id !== e.id), { id: e.id, name: e.name, label: toolActivityLabel(e.name, e.args, e.label) }];
      return { ...phase(a, 'tools', runningLabel(running), now), running, label: runningLabel(running) };
    }
    case 'tool_end': {
      const running = a.running.filter((r) => r.id !== e.id);
      const done = { ...a, running, toolsDone: a.toolsDone + 1 };
      if (running.length) return { ...done, label: runningLabel(running) };
      return phase(done, 'thinking', 'Reviewing results', now);
    }
    case 'sandbox':
      if (e.status === 'starting') return phase(a, 'sandbox', e.message ?? 'Starting the sandbox', now);
      return a.phase === 'sandbox' ? phase(a, 'thinking', 'Thinking', now) : a;
    case 'approval':
      return phase({ ...a, running: [] }, 'waiting', 'Waiting for your approval', now);
    case 'agent':
      if (e.status === 'start') return phase(a, 'tools', e.name === 'browser' ? 'Browsing the web' : `Running the ${e.name} agent`, now);
      return a;
    default:
      return a;
  }
}

interface ActivityState {
  byConversation: Record<string, Activity | undefined>;
  start: (conversationId: string, messageId: string) => void;
  event: (conversationId: string, e: ChatStreamEvent) => void;
  set: (conversationId: string, label: string, p?: ActivityPhase) => void;
  end: (conversationId: string) => void;
}

export const useActivityStore = create<ActivityState>((setState) => ({
  byConversation: {},
  start: (conversationId, messageId) =>
    setState((s) => ({ byConversation: { ...s.byConversation, [conversationId]: startActivity(messageId) } })),
  event: (conversationId, e) =>
    setState((s) => {
      const cur = s.byConversation[conversationId];
      if (!cur) return s;
      const next = reduceActivity(cur, e);
      return next === cur ? s : { byConversation: { ...s.byConversation, [conversationId]: next } };
    }),
  set: (conversationId, label, p = 'thinking') =>
    setState((s) => {
      const cur = s.byConversation[conversationId];
      if (!cur) return s;
      return { byConversation: { ...s.byConversation, [conversationId]: phase(cur, p, label, Date.now()) } };
    }),
  end: (conversationId) =>
    setState((s) => {
      if (!s.byConversation[conversationId]) return s;
      const next = { ...s.byConversation };
      delete next[conversationId];
      return { byConversation: next };
    }),
}));
