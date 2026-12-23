import { useLayoutEffect, useRef } from 'react';
import { startStage } from './stage-timing';

// One measurement per displayed source. Proxy and direct retries are part
// of the wait. An offscreen video with no mounted decoder starts no timer.
export function usePreviewTiming(stage: 'image_preview' | 'video_first_frame', source: string,
  active: boolean, ready: boolean, failed: boolean) {
  const finish = useRef<ReturnType<typeof startStage> | undefined>(undefined);
  useLayoutEffect(() => {
    if (source && active) finish.current = startStage(stage);
    return () => {
      finish.current?.('cancelled');
      finish.current = undefined;
    };
  }, [stage, source, active]);
  useLayoutEffect(() => {
    if (failed || ready) finish.current?.(failed ? 'failed' : 'ok');
  }, [failed, ready, active]);
}
