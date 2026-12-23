import { describe, expect, it } from 'vitest';
import { buildImageResultNodes, imageGalleryEntries, imageGallerySelectionPatch, imageResultGroupPatch, imageResultUrlUpgrade } from './image-result-group';

describe('grouped image result state', () => {
  it('keeps batches and legacy history ordered when selecting an older primary and replaying completion', () => {
    let data: Record<string, unknown> = { url: '/a.png', imageResults: ['/a.png', '/b.png'], imageResultTaskId: 'old', mediaTaskId: 'old', model: 'gpt-image-2', activeVersionId: 'v-old', activeVersionTimestamp: 10,
      versions: [{ id: 'legacy', url: '/legacy.png', timestamp: 5, model: 'seedream' }] };
    data = { ...data, ...imageResultGroupPatch(data, '/c.png', ['/c.png', '/d.png'], 'new', 20) };
    const expected = ['/c.png', '/d.png', '/a.png', '/b.png', '/legacy.png'];
    expect(imageGalleryEntries(data).map(entry => entry.url)).toEqual(expected);
    data = { ...data, ...imageGallerySelectionPatch(data, '/b.png') };
    expect(data).toMatchObject({ url: '/b.png', imageResults: ['/a.png', '/b.png'], mediaTaskId: 'old' });
    expect(imageGalleryEntries(data).map(entry => entry.url)).toEqual(expected);
    data = { ...data, ...imageResultGroupPatch(data, '/c.png', ['/c.png', '/d.png'], 'new', 30) };
    expect(data.url).toBe('/b.png');
    expect(imageGalleryEntries(data).map(entry => entry.url)).toEqual(expected);
    data = { ...data, ...imageGallerySelectionPatch(data, '/legacy.png') };
    expect(data).toMatchObject({ url: '/legacy.png', model: 'seedream', imageResults: undefined });
    expect(imageGalleryEntries(data).map(entry => entry.url)).toEqual(expected);
    const source = { id: 'source', type: 'imageNode', position: { x: 0, y: 0 }, data };
    const copies = buildImageResultNodes(source, [source]);
    expect(copies.map(node => node.data.url)).toEqual(expected);
    const selected = { ...source, data: { ...data, ...imageGallerySelectionPatch(data, '/d.png') } };
    expect(buildImageResultNodes(selected, [selected, ...copies])).toEqual([]);
  });

  it('upgrades a historical batch while preserving its selected main and all siblings', () => {
    const data = { url: '/current.png', versions: [{ id: 'old', url: '/old.png', timestamp: 1, imageResults: ['/old.png', 'https://example.com/b.png'] }] };
    const patch = imageResultUrlUpgrade(data, 'https://example.com/b.png', '/b.png');
    expect(imageGalleryEntries({ ...data, ...patch }).map(entry => entry.url)).toEqual(['/current.png', '/old.png', '/b.png']);
    expect(patch).not.toHaveProperty('url');
  });
  it('maps a selected image by position when same-task signed URLs change', () => {
    const old = ['https://media.example/a.png?sign=old', 'https://media.example/b.png?sign=old'];
    const next = old.map(url => url.replace('old', 'new'));
    const patch = imageResultGroupPatch({
      imageResults: old, imageResultTaskId: 'task', url: old[1], mediaTaskId: 'task', versions: [],
    }, next[0], next, 'task');
    expect(patch).toMatchObject({ imageResults: next, url: next[1], output: next[1], originalUrl: next[1], referenceValue: next[1] });
    expect(patch.versions).toEqual([]);
  });

  it('resets the selected image on a new task, including a single-image result', () => {
    const previous = { imageResults: ['/uploads/a.png', '/uploads/b.png'], imageResultTaskId: 'old', url: '/uploads/b.png', mediaTaskId: 'old' };
    const batch = imageResultGroupPatch(previous, '/uploads/c.png', ['/uploads/c.png', '/uploads/d.png'], 'new');
    expect(batch).toMatchObject({ imageResults: ['/uploads/c.png', '/uploads/d.png'], imageResultTaskId: 'new', url: '/uploads/c.png' });
    const single = imageResultGroupPatch(previous, '/uploads/c.png', undefined, 'single');
    expect(single).toMatchObject({ imageResults: undefined, imageResultTaskId: undefined, url: '/uploads/c.png' });
  });

  it('upgrades a secondary URL without replacing the selected primary', () => {
    const patch = imageResultUrlUpgrade({ imageResults: ['/uploads/a.png', 'https://media.example/b.png'], url: '/uploads/a.png' }, 'https://media.example/b.png', '/uploads/b.png');
    expect(patch).toEqual({ imageResults: ['/uploads/a.png', '/uploads/b.png'] });
  });
});

describe('sparse image delivery', () => {
  const staged = (n: number) => '/uploads/staging/generated/2026-12/12345678-1234-1234-1234-12345678900' + n + '.png';
  const final = (n: number) => staged(n).replace('/uploads/staging', 'https://cdn.myqcloud.com');
  const task = 'batch';
  function deliver(data: Record<string, unknown>, incoming: string[], ids?: number[], preview = false) {
    return { ...data, ...imageResultGroupPatch(data, incoming[0], incoming, task, 50, { indices: ids, preview }) };
  }
  it.each(['all','skip','repeat','permutation','legacy'])('keeps the selected third image after %s delivery', mode => {
    let data = deliver({}, [staged(2), staged(3)], [1, 2], true);
    data = { ...data, ...imageGallerySelectionPatch(data, staged(3)) };
    if (mode === 'all') data = deliver(data, [staged(1), staged(2), staged(3)], [0, 1, 2], true);
    if (mode === 'repeat') data = deliver(data, [staged(2)], [1], true);
    if (mode === 'permutation') data = deliver(data, [final(3), final(1), final(2)], [2, 0, 1]);
    else data = deliver(data, [final(1), final(2), final(3)], mode === 'legacy' ? undefined : [0, 1, 2]);
    expect(data.url).toBe(final(3));
    expect(data.imageResults).toEqual([final(1), final(2), final(3)]);
    expect(imageGalleryEntries(data).map(entry => entry.url)).toEqual(data.imageResults);
  });
  it('honors stable slots even for custom CDN names while removing discarded results', () => {
    let data = deliver({}, ['/uploads/staging/generated/b.png','/uploads/staging/generated/c.png'], [1, 2], true);
    data = { ...data, ...imageGallerySelectionPatch(data, '/uploads/staging/generated/c.png') };
    const urls = ['https://gallery.test/a','https://gallery.test/c'];
    data = deliver(data, urls, [0, 2]);
    expect(data).toMatchObject({ imageResults: urls, imageResultIndices: [0, 2], url: urls[1] });
    data = deliver(data, [urls[0]], [0]);
    expect(data.imageResults).toBeUndefined();
    expect(data.url).toBe(urls[0]);
  });
  it('retains one out-of-order result through promotion and does not reuse another slot', () => {
    let data = deliver({}, [staged(3)], [2], true);
    data = deliver(data, [staged(1)], [0], true);
    expect(data).toMatchObject({ imageResults:[staged(1),staged(3)], url:staged(3) });
    data = deliver(data, [final(1), final(2), final(3)]);
    expect(data).toMatchObject({ imageResults:[final(1), final(2), final(3)], url:final(3) });
  });
});
