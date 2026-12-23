import { describe, expect, it } from 'vitest';
import { hasTaskPreview, loadedMediaSource, sameGeneratedMedia, taskMediaPatch, uniqueMediaVersions } from './media-result-state';

const file = '2026-09/11111111-2222-4333-8444-555555555555.png';
const preview = `/uploads/staging/generated/${file}`;
const final = `https://bucket.oss-cn-beijing.aliyuncs.com/ccy-canvas/generated/${file}`;

describe('generated media identity', () => {
  it('keeps a decoded preview across promotion but recovers failed loads and new results', () => {
    expect(loadedMediaSource(preview, final, true)).toBe(preview);
    expect(loadedMediaSource(preview, final, false)).toBe(final);
    expect(loadedMediaSource(preview, final.replace('555555555555', '666666666666'), true)).not.toBe(preview);
    expect(loadedMediaSource('https://a.example/result.png', 'https://b.example/result.png', true)).toBe('https://b.example/result.png');
  });
  it('recognizes staging and promoted objects, including subpath deployments', () => {
    expect(sameGeneratedMedia(preview, final)).toBe(true);
    expect(sameGeneratedMedia(`https://canvas.example/ccy${preview}`, final)).toBe(true);
    expect(sameGeneratedMedia(preview, `https://bucket.cos.ap-beijing.myqcloud.com/generated/${file}`)).toBe(true);
    expect(sameGeneratedMedia(preview, 'https://unrelated.example/' + file)).toBe(false);
    expect(sameGeneratedMedia('https://a.example/result.png', 'https://b.example/result.png')).toBe(false);
  });

  it('counts first preview, repeat preview and final URL as one generation', () => {
    let data = taskMediaPatch({}, preview, 'task-1', 10);
    data = { ...data, ...taskMediaPatch(data, preview, 'task-1', 20) };
    data = { ...data, ...taskMediaPatch(data, final, 'task-1', 30) };
    expect(data.versions).toEqual([]);
    expect(data.url).toBe(final);
    expect(data.activeVersionTimestamp).toBe(10);
  });

  it('preserves the real previous result when the first preview replaces it', () => {
    const old = { url: 'https://example.com/old.png', activeVersionId: 'old', poster: 'old-poster', mediaWidth: 1600, mediaHeight: 900 };
    const data = { ...old, ...taskMediaPatch(old, preview, 'task-2', 10) };
    expect(data.mediaWidth).toBeUndefined();
    expect(data.mediaHeight).toBeUndefined();
    const promoted = taskMediaPatch(data, final, 'task-2', 30);
    expect(promoted.versions).toEqual([expect.objectContaining({ id: 'old', url: old.url })]);
    expect(data.poster).toBeUndefined();
  });

  it('keeps newly measured dimensions when only the storage URL changes', () => {
    const staged = { ...taskMediaPatch({}, preview, 'task-3', 10), mediaWidth: 1024, mediaHeight: 1024 };
    const promoted = { ...staged, ...taskMediaPatch(staged, final, 'task-3', 20) };
    expect([promoted.mediaWidth, promoted.mediaHeight]).toEqual([1024, 1024]);
  });

  it('repairs legacy preview duplicates but preserves distinct historical outputs', () => {
    const older = { id: 'old', url: 'https://example.com/old.png', timestamp: 1 };
    const duplicate = { id: 'preview', url: preview, timestamp: 2 };
    expect(uniqueMediaVersions(final, [duplicate, older])).toEqual([older]);
    expect(taskMediaPatch({ url: preview, versions: [older] }, final, 'legacy').versions).toEqual([older]);
  });

  it('only exposes a current task preview, not the old result during a re-run', () => {
    expect(hasTaskPreview({ url: preview, status: 'running', taskPhase: 'persisting' })).toBe(true);
    expect(hasTaskPreview({ url: preview, status: 'running', taskPhase: 'generating' })).toBe(false);
    expect(hasTaskPreview({ taskPhase: 'persisting' })).toBe(false);
  });
});
