// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadMediaFile } from './media-download';

describe('downloadMediaFile', () => {
  const originalFetch = globalThis.fetch;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalClick = HTMLAnchorElement.prototype.click;

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:test');
    URL.revokeObjectURL = vi.fn();
    HTMLAnchorElement.prototype.click = vi.fn();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    HTMLAnchorElement.prototype.click = originalClick;
    vi.useRealTimers();
  });

  it('reports byte progress and saves the original file', async () => {
    globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-type': 'image/png', 'content-length': '3' },
    }));
    const progress = vi.fn();
    await downloadMediaFile('/uploads/image.png', 'image.png', progress);
    expect(progress).toHaveBeenCalledWith({ loaded: 3, total: 3, attempt: 1 });
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
  });

  it('retries an interrupted response instead of saving a partial file', async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), {
        headers: { 'content-type': 'video/mp4', 'content-length': '3' },
      }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-type': 'video/mp4', 'content-length': '3' },
      }));
    const saving = downloadMediaFile('/uploads/video.mp4', 'video.mp4');
    await vi.runAllTimersAsync();
    await saving;
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
  });

  it('does not retry a missing original file', async () => {
    globalThis.fetch = vi.fn(async () => new Response('missing', { status: 404 }));
    await expect(downloadMediaFile('/uploads/missing.mp4', 'missing.mp4')).rejects.toThrow('原文件已不存在');
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });

  it('hands an owned cloud file to the browser without buffering or proxying its bytes', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ data: { url: 'https://bucket.example/video.webm?temporary=signature' } }), {
      headers: { 'content-type': 'application/json' },
    }));
    await downloadMediaFile('https://bucket.example/video.webm', 'video.webm');
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('/api/app/download-link?');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
  });

  it('retains verified proxy downloads when a remote host cannot be signed', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { url: '' } })))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-type': 'image/png', 'content-length': '3' },
      }));
    await downloadMediaFile('https://unrelated.example/image.png', 'image.png');
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
  });

  it.each([400, 403, 404, 410, 451])('reports upstream %s before opening a broken native download', async status => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ data: { url: '', source_status: status } })));
    await expect(downloadMediaFile('https://bucket.example/video.mp4', 'video.mp4')).rejects.toThrow(status === 400 ? '素材地址无法访问' : status === 404 || status === 410 ? '原文件已不存在' : '云存储拒绝访问');
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('does not repeatedly fetch an object disabled by its storage provider', async () => {
    globalThis.fetch = vi.fn(async () => new Response('source unavailable', {
      status: 451, headers: { 'x-media-source-status': '451' },
    }));
    await expect(downloadMediaFile('/uploads/legacy.mp4', 'video.mp4')).rejects.toThrow('云存储拒绝访问');
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  });

  it('does not retry a permanent storage network configuration failure', async () => {
    globalThis.fetch = vi.fn(async () => new Response('blocked address', {
      status: 400, headers: { 'x-media-source-status': '400' },
    }));
    await expect(downloadMediaFile('/uploads/legacy.mp4', 'video.mp4')).rejects.toThrow('素材地址无法访问');
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });
});
