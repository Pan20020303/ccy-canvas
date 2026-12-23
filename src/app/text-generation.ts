import { create } from 'zustand';

// Live tokens are UI-only. Keeping them outside the document prevents undo,
// collaboration, recovery and autosave from ever recording an incomplete reply.
type Drafts = Record<string, string>;
const drafts = create<Drafts>(() => ({}));
const key = (project: string, node: string) => JSON.stringify([project, node]);

export const useTextPreview = (project: string, node: string) => drafts(s => s[key(project, node)]);
export function setTextPreview(project: string, node: string, value?: string) {
  const next = { ...drafts.getState() };
  if (value === undefined) delete next[key(project, node)];
  else next[key(project, node)] = value;
  drafts.setState(next, true);
}
export function resetTextPreviews() { drafts.setState({}, true); }

/** The server sends a terminal done frame containing the entire verified
 * reply. EOF alone may follow a disconnect and cannot commit partial tokens. */
export async function readTextReply(response: Response, current: () => boolean,
  preview: (value: string) => void, zh: boolean): Promise<string | null> {
  const failed = zh ? '文本生成失败，已保留原稿。' : 'Text generation failed. Your draft was retained.';
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(typeof details?.error === 'string' ? details.error : failed);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(failed);
  const decoder = new TextDecoder();
  let buffer = '', partial = '', lastPaint = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (!current()) return null;
      if (chunk.done) throw new Error(zh ? '生成连接中断，已保留原稿。' : 'Stream interrupted. Your draft was retained.');
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop()!;
      for (const frame of frames) {
        const line = frame.split(/\r?\n/).find(l => l.startsWith('data:'));
        if (!line) continue;
        const event = JSON.parse(line.slice(5)) as { type: string; content?: string; message?: string };
        if (event.type === 'error') throw new Error(event.message || failed);
        if (event.type === 'done') {
          if (typeof event.content !== 'string' || !event.content.trim()) {
            throw new Error(zh ? '生成结果为空，已保留原稿。' : 'Empty reply. Your draft was retained.');
          }
          return event.content;
        }
        if (event.type === 'token') {
          partial += event.content ?? '';
          const now = Date.now();
          if (now - lastPaint >= 40) { lastPaint = now; preview(partial); }
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
