import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchMediaBlob } from './media-transfer';

afterEach(() => vi.unstubAllGlobals());
const MB = 1024 * 1024;
const fixture = () => {
  const bytes = new Uint8Array(13 * MB + 37);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 13 + Math.floor(i / MB)) % 251;
  return bytes;
};
const rangeResponse = (bytes: Uint8Array, range: string, extra: Record<string, string> = {}) => {
  const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
  const start = Number(a), end = Math.min(Number(b), bytes.length - 1);
  return new Response(bytes.slice(start, end + 1), { status: 206, headers: {
    'content-type': 'video/mp4', 'content-range': `bytes ${start}-${end}/${bytes.length}`,
    'content-length': String(end - start + 1), etag: '"version-1"', ...extra,
  } });
};

describe('verified media transfer', () => {
  it('assembles out-of-order ranges exactly with at most three concurrent requests', async () => {
    const bytes = fixture();
    let active = 0, peak = 0;
    vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
      active++; peak = Math.max(peak, active);
      const range = (init.headers as Record<string, string>).Range;
      await new Promise(resolve => setTimeout(resolve, range.startsWith('bytes=1048576-') ? 10 : 0));
      active--;
      return rangeResponse(bytes, range);
    }));
    const progress = vi.fn();
    const blob = await fetchMediaBlob('/uploads/video.mp4', progress);
    expect(Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    expect(peak).toBe(3);
    expect(blob.type).toBe('video/mp4');
    expect(progress).toHaveBeenLastCalledWith(bytes.length, bytes.length);
  });

  it('retries only an interrupted range and never saves its partial bytes', async () => {
    const bytes = fixture();
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
      const range = (init.headers as Record<string, string>).Range;
      requests.push(range);
      const response = rangeResponse(bytes, range);
      if (range.startsWith('bytes=1048576-') && requests.filter(r => r === range).length === 1) {
        return new Response(bytes.slice(MB, MB + 7), { status: 206, headers: response.headers });
      }
      return response;
    }));
    const blob = await fetchMediaBlob('/uploads/video.mp4', vi.fn());
    expect(Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    expect(requests.filter(r => r.startsWith('bytes=0-'))).toHaveLength(1);
    expect(requests.filter(r => r.startsWith('bytes=1048576-'))).toHaveLength(2);
  });

  it.each(['ignored', 'changed', 'wrong-offset'])('rejects an %s range response without producing a file', async mode => {
    const bytes = fixture();
    vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
      const range = (init.headers as Record<string, string>).Range;
      if (range.startsWith('bytes=0-')) return rangeResponse(bytes, range);
      if (mode === 'ignored') return new Response(bytes, { headers: { 'content-type': 'video/mp4' } });
      return rangeResponse(bytes, range, mode === 'changed' ? { etag: '"version-2"' } : { 'content-range': `bytes 0-1/${bytes.length}` });
    }));
    await expect(fetchMediaBlob('/uploads/video.mp4', vi.fn())).rejects.toThrow('文件已变化');
  });

  it.each(['', 'public, immutable'])('restarts unversioned media as a single response even with %s', async cache => {
    const bytes = fixture();
    const request = vi.fn(async (_: string, init: RequestInit) => {
      if (init.headers) return rangeResponse(bytes, (init.headers as Record<string, string>).Range, { etag: '', 'cache-control': cache, 'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT' });
      return new Response(bytes, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } });
    });
    vi.stubGlobal('fetch', request);
    const blob = await fetchMediaBlob('/api/app/proxy-media?url=remote', vi.fn());
    expect(Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
