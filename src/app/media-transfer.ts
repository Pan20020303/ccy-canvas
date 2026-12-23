import { measureStage } from './stage-timing';

// Large immutable media can otherwise occupy one slow TCP stream for minutes.
// Probe with useful bytes, then fetch bounded ranges; never concatenate an
// ignored Range response or save an incomplete file.
const FIRST_BYTES = 1024 * 1024;
const PART_BYTES = 4 * 1024 * 1024;
const MAX_BYTES = 2 * 1024 * 1024 * 1024;
class PermanentFailure extends Error {}

async function retryTransfer<T>(signal: AbortSignal, operation: (attempt: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await operation(attempt);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PermanentFailure || attempt >= 3) throw error;
      await new Promise<void>((resolve, reject) => {
        const cancel = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', cancel);
          resolve();
        }, attempt * 250);
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
  }
}

interface TransferOptions {
  signal?: AbortSignal;
  parallelism?: number;
  onAttempt?: (attempt: number) => void;
  // Charge each chunk before keeping it, and release failed ranges on retry.
  accountBytes?: (delta: number) => void;
  checkSize?: (size: number) => void;
}

export function fetchMediaBlob(
  url: string, progress: (loaded: number, total: number | null) => void, options: TransferOptions = {},
): Promise<Blob> {
  return measureStage('original_fetch', () => transfer(url, progress, options), options.signal);
}

async function transfer(
  url: string, progress: (loaded: number, total: number | null) => void, options: TransferOptions = {},
): Promise<Blob> {
  const { signal, accountBytes, checkSize } = options;
  signal?.throwIfAborted();
  const master = new AbortController();
  const stop = () => master.abort(signal?.reason);
  signal?.addEventListener('abort', stop, { once: true });
  let loaded = 0, total: number | null = null, reported = 0;
  const report = (force = false) => {
    if (force || Date.now() - reported >= 100) { reported = Date.now(); progress(loaded, total); }
  };
  const open = async (range?: string, validator?: string) => {
    master.signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(master.signal.reason);
    master.signal.addEventListener('abort', abort, { once: true });
    let timer: ReturnType<typeof setTimeout>;
    const touch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(new Error('文件传输长时间无响应')), 30_000); };
    const close = () => { clearTimeout(timer); master.signal.removeEventListener('abort', abort); };
    touch();
    try {
      const response = await fetch(url, { credentials: 'include', signal: controller.signal,
        headers: range ? { Range: range, ...(validator ? { 'If-Range': validator } : {}) } : undefined });
      if (!response.ok) {
        await response.body?.cancel();
        const sourceStatus = Number(response.headers.get('x-media-source-status'));
        if (sourceStatus === 400) throw new PermanentFailure('素材地址无法访问（HTTP 400），请联系管理员检查存储配置。');
        if ([403, 451].includes(sourceStatus)) throw new PermanentFailure(`云存储拒绝访问此文件（HTTP ${sourceStatus}），请检查存储账号状态或文件权限。`);
        if ([404, 410].includes(sourceStatus)) throw new PermanentFailure('原文件已不存在');
        if (response.status === 401 || response.status === 403) throw new PermanentFailure('登录已过期或没有下载权限，请刷新页面后重试（HTTP ' + response.status + '）');
        if (response.status === 404) throw new PermanentFailure('原文件已不存在');
        const status = sourceStatus || response.status;
        const failure = [408, 429].includes(status) || status >= 500 ? Error : PermanentFailure;
        throw new failure(`下载失败（HTTP ${status}）`);
      }
      return { response, touch, close };
    } catch (error) { close(); throw error; }
  };
  type Request = Awaited<ReturnType<typeof open>>;
  const read = async (request: Request, expected: number | null): Promise<Blob> => {
    const { response, touch, close } = request;
    const reader = response.body?.getReader();
    // Bound JS heap use even for an upstream that ignores Range entirely.
    const parts: Blob[] = [];
    let chunks: BlobPart[] = [], buffered = 0;
    let received = 0;
    try {
      if (!reader) throw new Error('下载内容为空');
      while (true) {
        master.signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        master.signal.throwIfAborted();
        accountBytes?.(chunk.value.byteLength);
        received += chunk.value.byteLength;
        loaded += chunk.value.byteLength;
        if (loaded > MAX_BYTES || expected !== null && received > expected) throw new PermanentFailure('文件传输长度异常');
        chunks.push(chunk.value as BlobPart);
        buffered += chunk.value.byteLength;
        if (buffered >= FIRST_BYTES) {
          parts.push(new Blob(chunks));
          chunks = [];
          buffered = 0;
        }
        touch(); report();
      }
      if (!received || expected !== null && received !== expected) throw new Error('文件传输不完整');
      return new Blob([...parts, ...chunks]);
    } catch (error) { loaded -= received; accountBytes?.(-received); report(true); throw error; }
    finally { await reader?.cancel().catch(() => {}); reader?.releaseLock(); close(); }
  };
  const lengthOf = (response: Response) => {
    if (response.headers.has('content-encoding')) return null;
    const n = Number(response.headers.get('content-length'));
    return n > 0 && Number.isSafeInteger(n) ? n : null;
  };
  const checkMime = (response: Response) => {
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (mime && mime !== 'application/octet-stream' && !/^(image|video|audio)\//.test(mime)) throw new PermanentFailure('服务器返回的不是媒体文件');
    return mime;
  };
  // Each attempt owns and closes its response, even if validation fails
  // before reading. Only retry the failed segment, never completed ranges.
  const request = async <T>(
    range: string | undefined, validator: string | undefined,
    consume: (part: Request) => Promise<T>, initial = false,
  ) => retryTransfer(master.signal, async attempt => {
    if (initial) options.onAttempt?.(attempt);
    const part = await open(range, validator);
    try {
      return await consume(part);
    } finally {
      part.close();
      if (!part.response.bodyUsed) await part.response.body?.cancel().catch(() => {});
    }
  });
  const full = async (part: Request) => {
    if (part.response.status !== 200) throw new PermanentFailure('服务器返回了无效的完整文件');
    const mime = checkMime(part.response);
    total = lengthOf(part.response);
    if (total !== null) checkSize?.(total);
    if (total !== null && total > MAX_BYTES) throw new PermanentFailure('文件超过 2 GB 下载上限');
    const blob = await read(part, total);
    report(true);
    return new Blob([blob], { type: mime });
  };
  try {
    const range = /^(blob:|data:)/i.test(url) ? undefined : `bytes=0-${FIRST_BYTES - 1}`;
    const probe = await request(range, undefined, async part => {
      const response = part.response;
      if (response.status !== 206) return { complete: await full(part) };
      const mime = checkMime(response);
      const match = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
      if (!match) throw new PermanentFailure('服务器返回了无效的分段文件');
      const end = Number(match[1]), size = Number(match[2]);
      if (!Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES || end !== Math.min(FIRST_BYTES, size) - 1) {
        throw new PermanentFailure('文件传输长度异常');
      }
      total = size;
      checkSize?.(size);
      const etag = response.headers.get('etag');
      const validator = etag && /^"[^"]*"$/.test(etag) ? etag : undefined;
      // Only a strong validator pins every range to the same version.
      if (size > FIRST_BYTES && !validator) return null;
      return { first: await read(part, end + 1), mime, validator, size };
    }, true);
    if (!probe) return await request(undefined, undefined, full, true);
    if (probe.complete) return probe.complete;
    const { first, mime, validator, size } = probe;
    const parts: Blob[] = [first];
    const offsets: number[] = [];
    for (let start = first.size; start < size; start += PART_BYTES) offsets.push(start);
    let cursor = 0;
    const worker = async () => {
      while (cursor < offsets.length && !master.signal.aborted) {
        const index = cursor++, start = offsets[index], stop = Math.min(start + PART_BYTES, size) - 1;
        parts[index + 1] = await request(`bytes=${start}-${stop}`, validator, async part => {
          if (part.response.status !== 206 || part.response.headers.get('content-range') !== `bytes ${start}-${stop}/${size}` ||
              part.response.headers.get('etag') !== validator) {
            throw new PermanentFailure('文件已变化或服务器未正确返回分段');
          }
          return read(part, stop - start + 1);
        });
      }
    };
    const workers = Array.from({ length: Math.min(3, Math.max(1, options.parallelism ?? 3), offsets.length) },
      () => worker().catch(error => { master.abort(error); }));
    // Wait for sibling readers to release their charged bytes before the
    // batch drops the remaining reservation for a failed file.
    await Promise.all(workers);
    master.signal.throwIfAborted();
    report(true);
    return new Blob(parts, { type: mime });
  } finally {
    signal?.removeEventListener('abort', stop);
    master.abort();
  }
}
