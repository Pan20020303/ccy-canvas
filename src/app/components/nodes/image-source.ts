import { resolveApiUrl } from '../../api/client';
import { toRenderableMediaUrl } from '../../reference-media';

export async function loadImageElement(src: string): Promise<HTMLImageElement> {
  const target = toRenderableMediaUrl(src);
  const response = await fetch(target, { credentials: 'include' });
  if (!response.ok) {
    throw new Error(`Failed to load image: ${response.status}`);
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Image decode failed'));
      img.src = objectUrl;
    });
    return img;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function canvasToDataUrl(canvas: HTMLCanvasElement) {
  return canvas.toDataURL('image/png');
}

export function clampNumber(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function normalizeAssetUrl(rawUrl: string) {
  if (!rawUrl || /^https?:\/\//.test(rawUrl) || /^data:/.test(rawUrl)) {
    return rawUrl;
  }
  const apiBase = (import.meta.env.VITE_API_BASE_URL ?? '') as string;
  return apiBase ? `${apiBase.replace(/\/+$/, '')}${rawUrl}` : rawUrl;
}

export async function uploadImageSource(source: string, filename: string) {
  const res = await fetch(source);
  const blob = await res.blob();
  const form = new FormData();
  form.append('file', blob, filename);
  const uploadResp = await fetch(resolveApiUrl('/api/app/upload'), { method: 'POST', body: form, credentials: 'include' });
  if (!uploadResp.ok) {
    throw new Error(`Upload failed: ${uploadResp.status}`);
  }
  const json = await uploadResp.json();
  const rawUrl = json?.data?.url as string | undefined;
  if (!rawUrl) {
    throw new Error('Upload returned empty URL');
  }
  return normalizeAssetUrl(rawUrl);
}
