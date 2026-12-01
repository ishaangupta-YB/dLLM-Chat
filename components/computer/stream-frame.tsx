'use client';
// The desktop stream (noVNC) rendered at its native 1280x800 and scaled to
// fit its 16:10 box. View-only frames ignore pointer events entirely; the
// interactive frame (take over) receives input.
import { forwardRef, useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

export const STREAM_WIDTH = 1280;
export const STREAM_HEIGHT = 800;

export const StreamFrame = forwardRef<
  HTMLIFrameElement,
  { url: string; title: string; interactive?: boolean; className?: string; testId?: string }
>(function StreamFrame({ url, title, interactive = false, className, testId }, ref) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const update = () => setScale(el.clientWidth / STREAM_WIDTH);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={boxRef} className={cn('relative aspect-[16/10] w-full overflow-hidden bg-muted', className)}>
      {scale > 0 && (
        <iframe
          ref={ref}
          key={url}
          src={url}
          title={title}
          data-testid={testId}
          data-interactive={interactive || undefined}
          sandbox="allow-scripts allow-same-origin"
          referrerPolicy="no-referrer"
          allow=""
          tabIndex={interactive ? 0 : -1}
          aria-hidden={interactive ? undefined : true}
          className={cn('absolute top-0 left-0 origin-top-left border-0 bg-background', !interactive && 'pointer-events-none select-none')}
          style={{ width: STREAM_WIDTH, height: STREAM_HEIGHT, transform: `scale(${scale})` }}
        />
      )}
    </div>
  );
});
