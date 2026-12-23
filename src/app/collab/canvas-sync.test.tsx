// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCanvasSync } from './canvas-sync';
import { useStore } from '../store';
import { ApiClientError } from '../api/client';
import { subscribeCanvasAutosave } from '../canvas-autosave';

const api = vi.hoisted(() => ({get:vi.fn(), save:vi.fn(), fetch:vi.fn()}));
vi.mock('../api/projects', async load => ({ ...await load<object>(),getCanvas:api.get,saveCanvas:api.save }));
vi.mock('../auth/AuthProvider', () => ({ useAuth: () => ({ user:{id:'bob'} }) }));
const node = (content:string) => ({id:'note',type:'textNode',position:{x:0,y:0},data:{content}});
const canvas = (version:number, content:string) => ({project_id:'project',version,nodes:[node(content)],edges:[],groups:[]});
const state = useStore.getState;
let stream: {onmessage: ((message:{data:string}) => void) | null};
let root: Root, stop: () => void;
function Probe() { useCanvasSync(); return null; }
const deliver = async (frame: object) => act(async () => {
  stream.onmessage?.({data:JSON.stringify({uid:'alice', ...frame})});
});
const tick = async (ms:number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.useFakeTimers(); vi.resetAllMocks(); localStorage.clear();
  vi.stubGlobal('EventSource', class { onmessage=null; close(){} constructor(){stream=this;} });
  vi.stubGlobal('fetch',api.fetch.mockResolvedValue({ok:true}));
  useStore.setState(useStore.getInitialState(),true);
  api.get.mockResolvedValue(canvas(1,'old'));
  await state().switchBackendProject('project');
  stop=subscribeCanvasAutosave();
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(<Probe />));
  api.get.mockClear();
});
afterEach(() => {
  act(() => root.unmount()); stop(); vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren();
});

it('renders remote operations without becoming a writer, then verifies the committed revision before local save', async () => {
  await deliver({ops:{nodesUpsert:[node('preview')]}});
  expect(state().nodes[0].data.content).toBe('preview');
  expect(state().hasUnsavedCanvasChanges()).toBe(false);
  await tick(2500);
  expect(api.save).not.toHaveBeenCalled();
  expect(api.fetch).not.toHaveBeenCalled();
  api.get.mockResolvedValue(canvas(2,'authoritative'));
  await deliver({version:2,ops:null});
  expect(state().canvasRevision).toBe(2);
  expect(state().nodes[0].data.content).toBe('authoritative');
  await tick(2500);
  expect(api.save).not.toHaveBeenCalled();
  expect(api.fetch).not.toHaveBeenCalled();
  api.save.mockResolvedValue({version:3});
  act(() => state().updateNodeData('note',{content:'my edit'}));
  await tick(2500);
  expect(api.save.mock.calls[0][4].expectedVersion).toBe(2);
  expect(api.save.mock.calls[0][1][0].data.content).toBe('my edit');
});
it('does not overwrite concurrent local edits or silently advance the base before resolving a real conflict', async () => {
  api.save.mockRejectedValue(new ApiClientError({status:409,message:'conflict',code:'CONFLICT'}));
  act(() => state().updateNodeData('note',{content:'draft'}));
  await deliver({ops:{nodesUpsert:[node('other')]}});
  await deliver({version:2,ops:null});
  await tick(2500);
  expect(state().nodes[0].data.content).toBe('draft');
  expect(state().canvasRevision).toBe(1);
  expect(state().canvasSaveConflict).toBe(true);
  expect(state().canvasRecovery?.nodes[0].data.content).toBe('draft');
  expect(api.get).not.toHaveBeenCalled();
});
it('accepts version hints from a second tab of the same user and ignores stale revisions', async () => {
  api.get.mockResolvedValue(canvas(4,'new'));
  await deliver({uid:'bob', version:4, ops:null});
  await deliver({uid:'bob', version:3, ops:null});
  expect(api.get).toHaveBeenCalledOnce();
  expect(state().canvasRevision).toBe(4);
});
it('retains local work typed while a confirmed snapshot download is in flight', async () => {
  let finish!: (value:unknown) => void;
  api.get.mockImplementationOnce(() => new Promise(resolve => {finish=resolve;}));
  await deliver({version:2,ops:null});
  act(() => state().updateNodeData('note',{content:'typed'}));
  await act(async () => finish(canvas(2,'remote')));
  expect(state().nodes[0].data.content).toBe('typed');
  expect(state().canvasRevision).toBe(1);
  expect(state().hasUnsavedCanvasChanges()).toBe(true);
});
