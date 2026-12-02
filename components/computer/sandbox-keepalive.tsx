'use client';
// Keeps each running desktop of this tab alive while the tab is visible
// (heartbeat) and releases it on hide/close (beacon). When the server says it
// ended, the live card switches to its ended state.
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { useSandboxLifecycle } from '@/lib/sandbox/use-sandbox-lifecycle';
import { isRunning, useSandboxStore } from '@/lib/store/sandbox-store';

export function SandboxKeepAlive() {
  const desktops = useSandboxStore(
    useShallow((s) =>
      Object.values(s.byConversation)
        .map((c) => c.desktop)
        .filter(isRunning)
        .map((d) => `${d.id}:${d.token}`),
    ),
  );
  return desktops.map((key) => {
    const [id, token] = key.split(':');
    return <DesktopLifecycle key={key} id={id} token={token} />;
  });
}

function DesktopLifecycle({ id, token }: { id: string; token: string }) {
  useSandboxLifecycle(
    { id, token },
    {
      onEnded: (status, message) => {
        useSandboxStore.getState().markEnded(id, status);
        toast.message(message || (status === 'paused' ? 'The sandbox was paused.' : 'The sandbox session ended.'));
      },
      onExpires: (expiresAt) => useSandboxStore.getState().updateById(id, { expiresAt }),
    },
  );
  return null;
}
