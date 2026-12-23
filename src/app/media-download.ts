import { extractOriginalMediaUrl, toRenderableMediaUrl } from './reference-media';
import { fetchMediaBlob } from './media-transfer';
import { resolveApiUrl } from './api/client';

export type MediaDownloadProgress = { loaded: number; total: number | null; attempt: number };

const mediaExtensions: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mp4': 'm4a',
};

class MediaSourceError extends Error {
  constructor(status: number) {
    super(status === 400 ? '素材地址无法访问，请联系管理员检查存储配置。' : status === 404 || status === 410 ? '原文件已不存在' : `云存储拒绝访问此文件（HTTP ${status}），请检查存储账号状态或文件权限。`);
  }
}

export async function downloadMediaFile(
  src: string,
  filename: string,
  onProgress?: (progress: MediaDownloadProgress) => void,
): Promise<void> {
  const url = toRenderableMediaUrl(src);
  if (!url) throw new Error('素材还没有可下载的文件');

  // Let the browser stream owned cloud objects directly to disk. Routing a
  // large video through the app uplink and then buffering it as a Blob imposes
  // an unnecessary bandwidth cap and a second wait before the save begins.
  const original = extractOriginalMediaUrl(src);
  if (/^https?:\/\//i.test(original)) {
    try {
      const params = new URLSearchParams({ url: original, filename });
      const response = await fetch(resolveApiUrl(`/api/app/download-link?${params}`), {
        credentials: 'include', signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const result = await response.json() as { data?: { url?: string; source_status?: number } };
        if ([400, 403, 404, 410, 451].includes(result.data?.source_status ?? 0)) throw new MediaSourceError(result.data!.source_status!);
        const direct = result.data?.url;
        if (direct && new URL(direct).protocol === 'https:') {
          const link = document.createElement('a');
          link.href = direct; link.download = filename; link.rel = 'noreferrer';
          document.body.appendChild(link); link.click(); link.remove();
          return;
        }
      } else { await response.body?.cancel(); }
    } catch (error) {
      if (error instanceof MediaSourceError) throw error;
      // Unsupported stores and transient signing/probe failures retain the proxy.
    }
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      onProgress?.({ loaded: 0, total: null, attempt });
      const blob = await fetchMediaBlob(url, (loaded, total) => onProgress?.({ loaded, total, attempt }));
      const mime = blob.type;
      const objectUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = objectUrl;
        const extension = mediaExtensions[mime];
        link.download = extension ? `${filename.replace(/\.[^.]+$/, '')}.${extension}` : filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        // Large video saves may not start immediately after the click returns.
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
      }
      return;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : '';
      const permanent = /权限|登录|不存在|不是媒体文件|HTTP 4(?!08|29)/.test(message);
      if (permanent || attempt === 3) break;
      await new Promise(resolve => setTimeout(resolve, attempt * 500));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('下载失败，请稍后重试');
}
