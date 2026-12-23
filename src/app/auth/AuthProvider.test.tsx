// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './AuthProvider';

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), bind: vi.fn(),
  models: vi.fn(), state: { loadBackendProjects: vi.fn(), setBackendModels: vi.fn(), refreshBackendProjects: vi.fn() } }));
vi.mock('../api/client', () => ({ apiClient: { post: mocks.post, get: mocks.get } }));
vi.mock('../api/providerConfigs', () => ({ listAppProviderConfigs: mocks.models }));
vi.mock('../runtimeInvalidation', () => ({ subscribeRuntimeInvalidation: () => () => {} }));
vi.mock('../store', () => ({ useStore: (selector: any) => selector(mocks.state), bindStorageToUser: mocks.bind }));
let auth: ReturnType<typeof useAuth>;
function Probe() { auth = useAuth(); return null; }
let root: Root;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.models.mockReset().mockResolvedValue([]);
  mocks.state.setBackendModels.mockClear();
  mocks.get.mockReset().mockResolvedValue({ user: { id: 'test-user', name: 'Test', email: 'test@example.invalid', role: 'member' } });
  mocks.post.mockReset(); mocks.bind.mockReset().mockResolvedValue(undefined);
  mocks.state.refreshBackendProjects.mockReset();
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => { root.render(<AuthProvider><Probe /></AuthProvider>); });
  mocks.bind.mockClear();
  mocks.state.refreshBackendProjects.mockClear();
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

it('clears the asset operation owner only after logout is acknowledged', async () => {
  let finish!: () => void;
  mocks.post.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  let result!: Promise<void>;
  act(() => { result = auth.logout(); });
  expect(mocks.bind).not.toHaveBeenCalled();
  await act(async () => { finish(); await result; });
  expect(mocks.post).toHaveBeenCalledWith('/api/auth/logout');
  expect(mocks.bind).toHaveBeenCalledExactlyOnceWith('');
  expect(auth.user).toBeNull();
});

it('keeps the current owner when logout fails', async () => {
  mocks.post.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { await expect(auth.logout()).rejects.toThrow('offline'); });
  expect(mocks.bind).not.toHaveBeenCalled();
  expect(auth.user?.id).toBe('test-user');
});

it('waits for account storage restoration before loading backend projects', async () => {
  let finishBinding!: () => void;
  mocks.bind.mockImplementationOnce(() => new Promise<void>(resolve => { finishBinding = resolve; }));
  mocks.post.mockResolvedValueOnce({ user: { id: 'returning-user', name: 'Returning', email: 'returning@example.invalid', role: 'member' } });

  let result!: Promise<unknown>;
  act(() => { result = auth.login({ email: 'returning@example.invalid', password: 'secret' }); });
  await act(async () => { await Promise.resolve(); });
  expect(mocks.bind).toHaveBeenCalledWith('returning-user');
  expect(mocks.state.refreshBackendProjects).not.toHaveBeenCalled();

  await act(async () => {
    finishBinding();
    await result;
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(mocks.state.refreshBackendProjects).toHaveBeenCalledTimes(1);
});

it('starts models and metadata concurrently without fetching a canvas on login', async () => {
  let finish!: (configs: unknown[]) => void;
  mocks.models.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  mocks.post.mockResolvedValueOnce({ user: { id: 'next' } });
  await act(async () => { await auth.login({ email: 'other', password: 'test' }); });
  expect(mocks.state.refreshBackendProjects).toHaveBeenCalledOnce();
  expect(mocks.state.loadBackendProjects).not.toHaveBeenCalled();
  await act(async () => { await auth.logout(); finish([{ id: 'old' }]); });
  expect(mocks.state.setBackendModels).not.toHaveBeenCalledWith([{ id: 'old' }]);
});

it('rebinds a different cookie owner on refocus and ignores a late credit response after logout', async () => {
  mocks.get.mockResolvedValueOnce({ user: { id: 'other' } });
  await act(async () => { await auth.refreshCredits(); });
  expect(mocks.bind).toHaveBeenCalledWith('other');
  let resolve!: (value: unknown) => void;
  mocks.get.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const pending = auth.refreshCredits();
  await act(async () => { await auth.logout(); resolve({user: {id:'other'}}); await pending; });
  expect(auth.user).toBeNull();
  expect(mocks.bind).toHaveBeenLastCalledWith('');
});
