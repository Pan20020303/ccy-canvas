import { resolveApiUrl } from './api/client';

// No URLs, prompts, object keys, or user IDs
// in entries. Bound retention independently so previews never evict downloads.
type Stage = 'canvas_fetch' | 'image_preview' | 'video_first_frame' |
  'original_fetch' | 'download_link' | 'zip_pack';
type Outcome = 'ok' | 'failed' | 'cancelled' | 'fallback';
type Sample = {stage: Stage; duration_ms: number; outcome: Outcome};
let queue: Sample[] = [];
let scheduled = false;

// Never block a save or retry a failed metrics request. A burst of
// 500 previews cannot create 500 extra requests.
function enqueue(sample: Sample) {
  if (!import.meta.env.PROD || typeof window === 'undefined') return;
  if (queue.length < 32) queue.push(sample);
  if (scheduled) return;
  scheduled = true;
  window.setTimeout(() => {
    const samples = queue;
    queue = [];
    scheduled = false;
    void sendSamples(samples);
  }, 5000);
}

export async function sendSamples(samples: Sample[]) {
  try {
    const endpoint = new URL(resolveApiUrl('/api/app/stage-timings'), window.location.href);
    if (endpoint.origin !== window.location.origin) return;
    await fetch(endpoint, {
      method: 'POST', credentials: 'same-origin', redirect: 'error', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ samples }),
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* Timing data is expendable when offline. */ }
}

export function startStage(stage: Stage) {
  const clock = globalThis.performance;
  const start = clock?.now?.();
  let ended = false;
  return (outcome: Outcome = 'ok') => {
    if (ended || start === undefined) return;
    ended = true;
    try {
      const duration_ms = Math.round(clock.now() - start);
      if (duration_ms >= 0 && duration_ms <= 3_600_000) enqueue({ stage, duration_ms, outcome });
      const name = 'ccy.' + stage;
      if (clock.getEntriesByName(name, 'measure').length >= 200) clock.clearMeasures(name);
      clock.measure(name, { start, detail: { outcome } });
    } catch {
      // A browser without User Timing Level 3 must still complete the action.
    }
  };
}

export async function measureStage<T>(stage: Stage, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const end = startStage(stage);
  try {
    const value = await work();
    end();
    return value;
  } catch (error) {
    end(signal?.aborted || (error instanceof Error && error.name === 'AbortError') ? 'cancelled' : 'failed');
    throw error;
  }
}
