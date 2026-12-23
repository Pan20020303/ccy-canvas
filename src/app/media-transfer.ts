// Large immutable media can otherwise occupy one slow TCP stream for minutes.
// Probe with useful bytes, then fetch bounded ranges; never concatenate an
// ignored Range response or save an incomplete file.
const FIRST_BYTES = 1024 * 1024;
const PART_BYTES = 4 * 1024 * 1024;
const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface TransferOptions {
  signal?: AbortSignal;
  parallelism?: number;
  // Charge each chunk before keeping it, and release failed ranges on retry.
  accountBytes?: (delta: number) => void;
  checkSize?: (size: number) => void;
}

export async function fetchMediaBlob(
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
        if (sourceStatus === 400) throw new Error('素材地址无法访问（HTTP 400），请联系管理员检查存储配置。');
        if ([403, 451].includes(sourceStatus)) throw new Error(`云存储拒绝访问此文件（HTTP ${sourceStatus}），请检查存储账号状态或文件权限。`);
        if ([404, 410].includes(sourceStatus)) throw new Error('原文件已不存在');
        if (response.status === 401 || response.status === 403) throw new Error('登录已过期或没有下载权限，请刷新页面后重试（HTTP ' + response.status + '）');
        if (response.status === 404) throw new Error('原文件已不存在');
        throw new Error(`下载失败（HTTP ${response.status}）`);
      }
      return { response, touch, close };
    } catch (error) { close(); throw error; }
  };
  type Request = Awaited<ReturnType<typeof open>>;
  const read = async (request: Request, expected: number | null): Promise<Blob> => {
    const { response, touch, close } = request;
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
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
        if (loaded > MAX_BYTES || expected !== null && received > expected) throw new Error('文件传输长度异常');
        chunks.push(chunk.value); touch(); report();
      }
      if (!received || expected !== null && received !== expected) throw new Error('文件传输不完整');
      return new Blob(chunks as BlobPart[]);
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
    if (mime && mime !== 'application/octet-stream' && !/^(image|video|audio)\//.test(mime)) throw new Error('服务器返回的不是媒体文件');
    return mime;
  };
  let first: Request | undefined;
  try {
    first = await open(/^(blob:|data:)/i.test(url) ? undefined : `bytes=0-${FIRST_BYTES - 1}`);
    const mime = checkMime(first.response);
    if (first.response.status !== 206) {
      total = lengthOf(first.response);
      if (total !== null) checkSize?.(total);
      if (total !== null && total > MAX_BYTES) throw new Error('文件超过 2 GB 下载上限');
      const blob = await read(first, total); report(true);
      return new Blob([blob], { type: mime });
    }
    const match = /^bytes 0-(\d+)\/(\d+)$/.exec(first.response.headers.get('content-range') || '');
    if (!match) throw new Error('服务器返回了无效的分段文件');
    const end = Number(match[1]); total = Number(match[2]);
    if (!Number.isSafeInteger(total) || total < 1 || total > MAX_BYTES || end !== Math.min(FIRST_BYTES, total) - 1) throw new Error('文件传输长度异常');
    checkSize?.(total);
    const etag = first.response.headers.get('etag');
    // Immutable cache directives and second-resolution mtimes cannot pin a
    // mutable URL to a single byte representation. Require a strong ETag.
    const validator = etag && /^"[^"]*"$/.test(etag) ? etag : undefined;
    if (total > FIRST_BYTES && !validator) {
      // A mutable, unversioned upstream cannot safely be assembled in parallel.
      await first.response.body?.cancel(); first.close();
      first = await open();
      if (first.response.status !== 200) throw new Error('服务器返回了无效的完整文件');
      const fullMime = checkMime(first.response);
      total = lengthOf(first.response);
      if (total !== null) checkSize?.(total);
      if (total !== null && total > MAX_BYTES) throw new Error('文件超过 2 GB 下载上限');
      const blob = await read(first, total); report(true);
      return new Blob([blob], { type: fullMime });
    }
    const parts: Blob[] = [await read(first, end + 1)];
    const offsets: number[] = [];
    for (let start = end + 1; start < total; start += PART_BYTES) offsets.push(start);
    let cursor = 0;
    const worker = async () => {
      while (cursor < offsets.length && !master.signal.aborted) {
        const index = cursor++, start = offsets[index], stop = Math.min(start + PART_BYTES, total!) - 1;
        for (let attempt = 0; ; attempt++) {
          try {
            const part = await open(`bytes=${start}-${stop}`, validator);
            if (part.response.status !== 206 || part.response.headers.get('content-range') !== `bytes ${start}-${stop}/${total}` ||
                part.response.headers.get('etag') !== validator) {
              await part.response.body?.cancel(); part.close();
              throw new Error('文件已变化或服务器未正确返回分段');
            }
            parts[index + 1] = await read(part, stop - start + 1);
            break;
          } catch (error) {
            if (attempt >= 2 || master.signal.aborted || /权限|登录|不存在|不是媒体|HTTP 4(?!08|29)|文件已变化/.test(String(error))) throw error;
            await sleep((attempt + 1) * 250);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, Math.max(1, options.parallelism ?? 3), offsets.length) }, () => worker().catch(error => { master.abort(error); throw error; })));
    report(true);
    return new Blob(parts, { type: mime });
  } finally { signal?.removeEventListener('abort', stop); master.abort(); first?.close(); await first?.response.body?.cancel().catch(() => {}); }
}
