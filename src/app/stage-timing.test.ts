// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { measureStage, sendSamples, startStage } from './stage-timing';

afterEach(() => { vi.unstubAllGlobals(); });

it('retains bounded measurements, finishes once and preserves errors', async () => {
  const measure = vi.fn(), clearMeasures = vi.fn();
  vi.stubGlobal('performance', {now: () => 3, getEntriesByName: () => Array(200), measure, clearMeasures});
  const done = startStage('video_first_frame');
  done(); done('cancelled');
  expect(clearMeasures).toHaveBeenCalledWith('ccy.video_first_frame');
  expect(measure).toHaveBeenCalledOnce();
  const failure = new Error('private payload');
  await expect(measureStage('canvas_fetch', async () => { throw failure; })).rejects.toBe(failure);
  expect(measure).toHaveBeenLastCalledWith('ccy.canvas_fetch', {start:3, detail:{outcome:'failed'}});
  expect(JSON.stringify(measure.mock.calls)).not.toContain('private');
});

it('sends only timings to the same origin and ignores offline failures', async () => {
  const post = vi.fn().mockRejectedValue(new Error('offline'));
  vi.stubGlobal('fetch', post);
  await sendSamples([{stage:'zip_pack',duration_ms:119,outcome:'ok'}]);
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0][0].origin).toBe(window.location.origin);
  expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({samples:[{stage:'zip_pack',duration_ms:119,outcome:'ok'}]});
});
