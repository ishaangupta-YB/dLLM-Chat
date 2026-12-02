'use client';

// Transient UI state of the coding-agent workspace (shared by the toolbar, the
// preview, the console and the mobile tabs). Not persisted except the device.
import { create } from 'zustand';

export type WorkspaceTab = 'preview' | 'code' | 'logs';
export type MobileTab = 'chat' | WorkspaceTab;
export type PreviewDevice = 'desktop' | 'tablet' | 'mobile';
export type LogLevel = 'log' | 'info' | 'warn' | 'error';

export interface ConsoleEntry {
  id: number;
  frame: number;
  level: LogLevel;
  message: string;
  timestamp: number;
}

export const DEVICE_WIDTH: Record<PreviewDevice, string> = {
  desktop: '100%',
  tablet: '768px',
  mobile: '390px',
};

/** v3: live state of the project's code sandbox (Vite engine). Not persisted. */
export type SandboxViewStatus = 'idle' | 'starting' | 'ready' | 'paused' | 'gone' | 'error';

export interface SandboxView {
  status: SandboxViewStatus;
  /** Public Vite dev server URL (https://5173-<id>.e2b.app). */
  previewUrl?: string;
  /** Sandbox the status refers to. */
  id?: string;
  message?: string;
}

const IDLE_SANDBOX: SandboxView = { status: 'idle' };

/** Android engine: live state of the device sandbox. Not persisted. */
export interface PhoneView {
  status: 'idle' | 'starting' | 'ready' | 'gone' | 'error';
  id?: string;
  /** MJPEG live view (token in the URL; owner only). */
  streamUrl?: string;
  /** POST endpoint for taps and typing (owner only). */
  inputUrl?: string;
  message?: string;
}

const IDLE_PHONE: PhoneView = { status: 'idle' };

const MAX_LOGS = 300;
let logId = 0;

interface WorkspaceState {
  tab: WorkspaceTab;
  mobileTab: MobileTab;
  device: PreviewDevice;
  reloadKey: number;
  /** Page rendered in the preview (multi-page projects). */
  page?: string;
  consoleOpen: boolean;
  logs: ConsoleEntry[];
  /** Bundled document currently shown (for "Open in new tab"). */
  html: string | null;
  setTab: (tab: WorkspaceTab) => void;
  setMobileTab: (tab: MobileTab) => void;
  setDevice: (d: PreviewDevice) => void;
  reload: () => void;
  setPage: (page: string | undefined) => void;
  setConsoleOpen: (open: boolean) => void;
  addLog: (frame: number, e: Omit<ConsoleEntry, 'id' | 'frame'>) => void;
  /** A new document is visible: keep only its logs. */
  swapFrame: (frame: number) => void;
  clearLogs: () => void;
  setHtml: (html: string | null) => void;
  sandbox: SandboxView;
  setSandbox: (v: SandboxView) => void;
  patchSandbox: (v: Partial<SandboxView>) => void;
  phone: PhoneView;
  setPhone: (v: PhoneView) => void;
  reset: () => void;
}

const DEVICE_KEY = 'dllm-chat:code-device';

function readDevice(): PreviewDevice {
  try {
    const v = localStorage.getItem(DEVICE_KEY);
    if (v === 'tablet' || v === 'mobile' || v === 'desktop') return v;
  } catch {
    /* ignore */
  }
  return 'desktop';
}

export const useWorkspaceStore = create<WorkspaceState>()((set) => ({
  tab: 'preview',
  mobileTab: 'chat',
  device: 'desktop',
  reloadKey: 0,
  page: undefined,
  consoleOpen: false,
  logs: [],
  html: null,
  setTab: (tab) => set({ tab }),
  setMobileTab: (mobileTab) => set({ mobileTab }),
  setDevice: (device) => {
    try {
      localStorage.setItem(DEVICE_KEY, device);
    } catch {
      /* ignore */
    }
    set({ device });
  },
  reload: () => set((s) => ({ reloadKey: s.reloadKey + 1 })),
  setPage: (page) => set({ page }),
  setConsoleOpen: (consoleOpen) => set({ consoleOpen }),
  addLog: (frame, e) =>
    set((s) => ({ logs: [...s.logs, { ...e, frame, id: ++logId }].slice(-MAX_LOGS) })),
  swapFrame: (frame) => set((s) => ({ logs: s.logs.filter((l) => l.frame >= frame) })),
  clearLogs: () => set({ logs: [] }),
  setHtml: (html) => set({ html }),
  sandbox: IDLE_SANDBOX,
  setSandbox: (sandbox) => set({ sandbox }),
  patchSandbox: (v) => set((s) => ({ sandbox: { ...s.sandbox, ...v } })),
  phone: IDLE_PHONE,
  setPhone: (phone) => set({ phone }),
  reset: () => set({ page: undefined, logs: [], html: null, tab: 'preview', sandbox: IDLE_SANDBOX, phone: IDLE_PHONE }),
}));

/** Load persisted UI preferences (call once on mount, client only). */
export function hydrateWorkspacePrefs() {
  useWorkspaceStore.setState({ device: readDevice() });
}
