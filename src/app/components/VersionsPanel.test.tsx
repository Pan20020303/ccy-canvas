// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VersionsPanel } from './VersionsPanel';
import { ApiClientError } from '../api/client';
import { useStore } from '../store';

const api = vi.hoisted(() => ({ list: vi.fn(), post: vi.fn(), flush: vi.fn(), get: vi.fn() }));
vi.mock('../api/client', async load => ({ ...await load<object>(), apiClient:{ get:api.list, post:api.post } }));
vi.mock('../api/projects', async load => ({ ...await load<object>(), saveCanvas:api.flush, getCanvas:api.get }));
let root: Root;
const saved = {project_id:'project', nodes:[],edges:[],groups:[],version:3};
const render = async (readOnly = false) => act(async () => {
  root.render(<VersionsPanel open projectId="project" readOnly={readOnly} language="zh" onClose={() => {}} />);
});
const button = (id: string) => document.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]');
const click = async (id: string) => act(async () => button(id)!.click());
const restore = async () => { await click('restore-version'); await click('confirm-restore'); };
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.resetAllMocks(); localStorage.clear();
  useStore.setState(useStore.getInitialState(),true);
  api.list.mockResolvedValue([{ id:'old',label:'earlier',created_at:'2026-12-01' }]);
  api.get.mockResolvedValue(saved);
  api.post.mockResolvedValue({id:'backup',version:4});
  await useStore.getState().switchBackendProject('project');
  api.get.mockClear();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

it('allows visitors to inspect the history without mutation controls', async () => {
  await render(true);
  expect(document.body.textContent).toContain('earlier');
  expect(button('save-version')).toBeNull();
  expect(button('restore-version')).toBeNull();
});
it('stops before snapshotting if the current canvas conflicts during flush', async () => {
  useStore.getState().addNode({id:'new',position:{x:1,y:1},data:{}});
  api.flush.mockRejectedValue(new ApiClientError({ status:409, code:'CONFLICT', message:'stale' }));
  await render(); await click('save-version');
  expect(api.post).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('未保存');
  expect(useStore.getState().canvasRecovery?.nodes[0].id).toBe('new');
});
it('passes the revision acknowledged by the flush, not the earlier revision', async () => {
  useStore.getState().addNode({id:'new',position:{x:1,y:1},data:{}});
  api.flush.mockResolvedValue({version:4});
  await render(); await click('save-version');
  expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/app/projects/project/versions',{label:'',expected_version:4});
  expect(document.body.textContent).toContain('已保存当前版本');
});
it.each([409, 500])('reports backup/restore rejection (%i) and leaves the current document open', async code => {
  api.post.mockRejectedValue(new ApiClientError({status:code,code:'RESTORE',message:'error'}));
  await render(); await restore();
  expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/app/versions/old/restore',{project_id:'project',expected_version:3});
  expect(api.get).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain(code === 409 ? '操作已取消' : '未能备份');
});
it.each(['offline','stale','success'])('verifies the restored version was actually loaded (%s)', async mode => {
  if (mode === 'offline') api.get.mockRejectedValue(new Error('503'));
  else api.get.mockResolvedValue({...saved,version: mode === 'success' ? 4 : 3});
  await render(); await restore();
  expect(api.get).toHaveBeenCalledExactlyOnceWith('project');
  expect(useStore.getState().canvasRevision).toBe(mode === 'success' ? 4 : 3);
  expect(document.body.textContent).toContain(mode === 'success' ? '原状态已自动备份' : '服务器已恢复，画布重载失败');
});

it('loads and verifies a legacy 204 restore without claiming a backup', async () => {
  api.get.mockResolvedValue({...saved,version:4});
  api.post.mockResolvedValue(undefined);
  await render(); await restore();
  expect(api.get).toHaveBeenCalledOnce();
  expect(useStore.getState().canvasRevision).toBe(4);
  expect(document.body.textContent).toContain('旧版服务未确认自动备份');
});
