// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { subscribeCanvasAutosave } from './canvas-autosave';
import { useStore } from './store';

const mock = vi.hoisted(() => ({ save: vi.fn(), get: vi.fn() }));
vi.mock('./api/projects', async load => ({ ...await load<object>(), saveCanvas: mock.save, getCanvas: mock.get }));

let unsubscribe: () => void;
beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  useStore.setState(useStore.getInitialState(), true);
  mock.get.mockResolvedValue({ version: 1, nodes: [], edges: [], groups: [{id:'g', name:'old', nodeIds:[]}] });
  mock.save.mockReset().mockResolvedValue({version: 2});
  await useStore.getState().switchBackendProject('p');
  unsubscribe = subscribeCanvasAutosave();
  await vi.advanceTimersByTimeAsync(2000);
  expect(mock.save).not.toHaveBeenCalled();
});
afterEach(() => { unsubscribe(); vi.useRealTimers(); });

it('saves a group rename after debounce and a color-only edit immediately on pagehide', async () => {
  useStore.getState().renameGroup('g', 'new');
  await vi.advanceTimersByTimeAsync(1999);
  expect(mock.save).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mock.save.mock.calls[0][3][0].name).toBe('new');
  useStore.getState().setGroupColor('g', '#abc');
  window.dispatchEvent(new Event('pagehide'));
  await vi.advanceTimersByTimeAsync(0);
  expect(mock.save.mock.calls[1][3][0].color).toBe('#abc');
  expect(mock.save.mock.calls[1][4]).toMatchObject({keepalive:true,expectedVersion:2});
});

it('keeps an edit made during the first PUT eligible for pagehide flushing', async () => {
  let finish!: (value: unknown) => void;
  mock.save.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  useStore.getState().renameGroup('g', 'first');
  await vi.advanceTimersByTimeAsync(2000);
  useStore.getState().renameGroup('g', 'last');
  finish({ version:2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(useStore.getState().hasUnsavedCanvasChanges()).toBe(true);
  window.dispatchEvent(new Event('pagehide'));
  await vi.advanceTimersByTimeAsync(0);
  expect(mock.save.mock.calls[1][3][0].name).toBe('last');
  expect(useStore.getState().hasUnsavedCanvasChanges()).toBe(false);
});
