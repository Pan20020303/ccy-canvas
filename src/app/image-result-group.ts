import type { Node } from '@xyflow/react';
import { mediaVersionSnapshot, sameGeneratedMedia, taskMediaPatch, uniqueMediaVersions } from './media-result-state';
import type { NodeVersion } from './store';

export function imageResultUrls(value: unknown, fallback = ''): string[] {
  const urls = Array.isArray(value)
    ? value.filter((url): url is string => typeof url === 'string' && Boolean(url.trim())).map(url => url.trim())
    : [];
  return urls.length ? urls : fallback ? [fallback] : [];
}

function galleryGroups(data: Record<string, unknown>): NodeVersion[] {
  const versions = Array.isArray(data.versions) ? data.versions as NodeVersion[] : [];
  const latest = versions.reduce((time, version) => Math.max(time, version.timestamp || 0), 0);
  return [mediaVersionSnapshot(data, 'current', latest + 1), ...versions]
    .sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));
}

function groupUrls(group: NodeVersion): string[] {
  const urls = imageResultUrls(group.imageResults, group.url);
  if (group.url && !urls.some(url => sameGeneratedMedia(url, group.url))) urls.unshift(group.url);
  return urls;
}

/** All models share one ordered gallery, including legacy single-image versions. */
export function imageGalleryEntries(data: Record<string, unknown>) {
  const seen: string[] = [];
  return galleryGroups(data).flatMap(group => groupUrls(group).flatMap((url, index) => {
    if (seen.some(previous => sameGeneratedMedia(previous, url))) return [];
    seen.push(url);
    const batchId = group.imageResultTaskId || group.mediaTaskId || group.id;
    return [{ url, index, batchId, prompt: group.prompt, model: group.model }];
  }));
}

export function imageGallerySelectionPatch(data: Record<string, unknown>, url: string): Record<string, unknown> | undefined {
  if (!imageGalleryEntries(data).some(entry => entry.url === url)) return undefined;
  const base = { url, output: url, originalUrl: url, referenceValue: url,
    poster: undefined, thumbnail: undefined, mediaWidth: undefined, mediaHeight: undefined,
    ...(['running', 'generating', 'queued'].includes(String(data.status)) ? {} : {
      status: 'done', error: undefined, lastGenerationError: undefined,
      lastGenerationFailedAt: undefined, queuedAfterTimeout: false, taskPhase: undefined,
    }),
  };
  if (imageResultUrls(data.imageResults, String(data.url || '')).some(value => sameGeneratedMedia(value, url))) return base;
  const versions = Array.isArray(data.versions) ? data.versions as NodeVersion[] : [];
  const target = versions.find(version => groupUrls(version).some(value => sameGeneratedMedia(value, url)));
  if (!target) return undefined;
  const latest = versions.reduce((time, version) => Math.max(time, version.timestamp || 0), 0);
  const snapshot = mediaVersionSnapshot(data, 'current', latest + 1);
  return {
    ...base,
    prompt: target.prompt ?? data.prompt, model: target.model ?? data.model,
    imageResults: target.imageResults, imageResultTaskId: target.imageResultTaskId,
    imageResultIndices: target.imageResultIndices,
    mediaTaskId: target.mediaTaskId,
    activeVersionId: target.id, activeVersionTimestamp: target.timestamp,
    versions: uniqueMediaVersions(url, [snapshot, ...versions.filter(version => version !== target)]),
  };
}

function indicesFor(raw: unknown, count: number): number[] | undefined {
  if (!Array.isArray(raw) || !count || raw.length !== count || new Set(raw).size !== count) return;
  if (raw.every(i => Number.isSafeInteger(i) && i >= 0)) return raw;
}

function preferredResultUrl(previous: string | undefined, incoming: string): string {
  if (!previous || previous === incoming) return incoming;
  const staging = (url: string) => url.includes('/staging/generated/');
  // A promoted URL supersedes a staging path, even on a custom CDN.
  if (staging(previous) && !staging(incoming)) return incoming;
  if (staging(incoming) && !staging(previous)) return previous;
  // A replay of an expiring provider URL must not undo local rehosting.
  if (previous.startsWith('/uploads/') && /^https?:\/\//i.test(incoming)) return previous;
  return incoming;
}

/** Preview events may be partial, sparse, reordered or repeated. A success
 * list is authoritative, whereas a legacy single-URL replay lacks the list. */
function mergeImageBatch(data: Record<string, unknown>, taskId: string, primary: string, values: unknown,
  indices: unknown, preview: boolean) {
  const incoming = imageResultUrls(values, primary);
  const sameBatch = data.imageResultTaskId === taskId || data.mediaTaskId === taskId;
  const previousPrimary = sameBatch && typeof data.url === 'string' ? data.url : '';
  const previous = sameBatch ? imageResultUrls(data.imageResults, previousPrimary) : [];
  const previousIndices = indicesFor(data.imageResultIndices, previous.length);
  const slots = indicesFor(indices, incoming.length);
  const selected = previous.findIndex(url => sameGeneratedMedia(url, previousPrimary));
  const selectedSlot = previousIndices?.[selected];
  const complete = !preview && (Boolean(slots) || Array.isArray(values) && values.length > 0);
  const rows = new Map<number, string>();
  const preservePartial = !complete && (slots && previousIndices || incoming.length < previous.length);
  if (preservePartial) previous.forEach((url, i) => rows.set(previousIndices?.[i] ?? i, url));
  incoming.forEach((url, i) => {
    const file = previous.findIndex(old => sameGeneratedMedia(old, url));
    const slot = slots?.[i] ?? (file >= 0 && preservePartial ? previousIndices?.[file] ?? file : i);
    const oldIndex = previousIndices ? previousIndices.indexOf(slot)
      : previous.length === incoming.length || preservePartial ? slot : -1;
    const old = previous[file >= 0 ? file : oldIndex];
    rows.set(slot, preferredResultUrl(old, url));
  });
  const ordered = [...rows].sort(([a], [b]) => a - b);
  const urls = ordered.map(([, url]) => url);
  const identities = ordered.map(([index]) => index);
  const matchingFile = urls.find(url => sameGeneratedMedia(url, previousPrimary));
  const matchingSlot = selectedSlot === undefined ? undefined : rows.get(selectedSlot);
  const fallback = previous.length === urls.length && !previousIndices ? urls[selected] : undefined;
  return { urls, identities, selected: matchingFile ?? matchingSlot ?? fallback ?? urls[0] ?? primary };
}

/** One task produces one node. Later responses for that task can fill in the
 * group or promote its URLs, while the user's selected image stays selected. */
export function imageResultGroupPatch(
  data: Record<string, unknown>,
  primary: string,
  values: unknown,
  taskId: string,
  now = Date.now(),
  delivery: { indices?: number[]; preview?: boolean } = {},
): Record<string, unknown> {
  // A completion replay may refer to a version the user has just moved into
  // history. Refresh that batch without stealing the selected historical image.
  const versions = Array.isArray(data.versions) ? data.versions as NodeVersion[] : [];
  const historical = versions.find(version => version.mediaTaskId === taskId || version.imageResultTaskId === taskId);
  if (historical && data.mediaTaskId !== taskId && data.imageResultTaskId !== taskId) {
    const patch = imageResultGroupPatch({ ...historical, versions: [], mediaTaskId: taskId }, primary, values, taskId, now, delivery);
    return { versions: versions.map(version => version === historical ? {
      ...version, url: String(patch.url), imageResults: patch.imageResults as string[] | undefined,
      imageResultTaskId: patch.imageResultTaskId as string | undefined,
      imageResultIndices: patch.imageResultIndices as number[] | undefined,
    } : version) };
  }
  const { urls, identities, selected } = mergeImageBatch(data, taskId, primary, values, delivery.indices, Boolean(delivery.preview));
  return {
    ...taskMediaPatch(data, selected, taskId, now),
    originalUrl: selected,
    referenceValue: selected,
    imageResults: urls.length > 1 ? urls : undefined,
    imageResultIndices: urls.length > 1 || delivery.indices?.length ? identities : undefined,
    imageResultTaskId: urls.length > 1 ? taskId : undefined,
  };
}

export function imageResultUrlUpgrade(data: Record<string, unknown>, original: string, stable: string): Record<string, unknown> {
  const urls = imageResultUrls(data.imageResults);
  const changedGroup = urls.includes(original);
  const changedPrimary = data.url === original;
  const versions = Array.isArray(data.versions) ? data.versions as NodeVersion[] : [];
  const changedHistory = versions.some(version => version.url === original || version.imageResults?.includes(original));
  if (!changedGroup && !changedPrimary && !changedHistory) return {};
  return {
    ...(changedHistory ? { versions: versions.map(version => ({ ...version,
      url: version.url === original ? stable : version.url,
      ...(version.imageResults ? { imageResults: version.imageResults.map(url => url === original ? stable : url) } : {}),
    })) } : {}),
    ...(changedGroup ? { imageResults: urls.map(url => url === original ? stable : url) } : {}),
    ...(changedPrimary ? { url: stable, output: stable, originalUrl: stable, referenceValue: stable } : {}),
  };
}

function stableUrlId(url: string): string {
  let hash = 2166136261;
  for (const char of url) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return `imported-${(hash >>> 0).toString(36)}`;
}

export function buildImageResultNodes(source: Node, existing: Node[]): Node[] {
  const data = source.data as Record<string, unknown>;
  const entries = imageGalleryEntries(data);
  const prefix = `node-image-result-${encodeURIComponent(source.id)}-`;
  const existingIds = new Set(existing.map(node => node.id));
  const columns = Math.max(1, Math.ceil(Math.sqrt(entries.length)));
  return entries.flatMap((entry, index) => {
    const { url, batchId } = entry;
    const id = `${prefix}${stableUrlId(url)}`;
    if (existingIds.has(id) || existing.some(node => node.data.imageResultSourceNodeId === source.id
      && sameGeneratedMedia(String(node.data.url || ''), url))) return [];
    return [{
      id,
      type: 'imageNode',
      position: {
        x: source.position.x + Math.max(source.width || 320, 320) + 60 + (index % columns) * 340,
        y: source.position.y + Math.floor(index / columns) * 320,
      },
      data: {
        url,
        output: url,
        originalUrl: url,
        status: 'done',
        sourceKind: 'generated',
        sourceName: `组图 ${index + 1}/${entries.length}`,
        prompt: entry.prompt,
        model: entry.model,
        imageResultSourceNodeId: source.id,
        imageResultSourceTaskId: batchId,
      },
    } as Node];
  });
}
