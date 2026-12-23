import { beforeEach, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), save: vi.fn(), create: vi.fn(), history: vi.fn() }));
vi.mock('./api/projects', async load => ({ ...await load<object>(), listProjects: api.list, getCanvas: api.get, saveCanvas: api.save, createProject: api.create }));
vi.mock('./api/history', () => ({ listHistoryFromServer: api.history }));
vi.mock('./api/tasks', () => ({ listActiveTasks: async () => [] }));

const project = (id: string) => ({ id, name: id, created_at: '', updated_at: '' });
const node = (id: string) => ({ id, type: 'textNode', position: { x: 0, y: 0 }, data: { content: id } });
const canvas = (id: string) => ({ project_id: id, nodes: [node(id)], edges: [], groups: [], version: 1 });
let mod: typeof import('./store');
let disk: Map<string, string>;
const state = () => mod.useStore.getState();
beforeEach(async () => {
  vi.resetModules(); vi.resetAllMocks();
  disk = new Map();
  vi.stubGlobal('localStorage', {
    get length() { return disk.size; }, key: (i: number) => [...disk.keys()][i] ?? null,
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => disk.set(key, value), removeItem: (key: string) => disk.delete(key),
  });
  api.list.mockResolvedValue([project('a'), project('b')]);
  api.get.mockImplementation(async (id: string) => canvas(id));
  api.save.mockResolvedValue({ version: 2 });
  api.history.mockResolvedValue([]);
  mod = await import('./store');
  await mod.bindStorageToUser('alice');
  await state().loadBackendProjects();
});

it.each(['new', 'returning', 'offline'])('isolates projects and history after logout for a %s account', async mode => {
  mod.useStore.setState({ history: [{ id: 'alice-history', title: 'secret' } as never] });
  state().addNode(node('alice-draft')); state().undoCanvas();
  await mod.bindStorageToUser('');
  if (mode === 'returning') {
    disk.set('cineflow-store-bob', JSON.stringify({ version: 5, state: { history: [{ id: 'bob-history' }], activeBackendProjectId: 'b' } }));
  }
  await mod.bindStorageToUser('bob');
  expect(state().backendProjects).toEqual([]);
  expect(state().canvasHydrated).toBe(false);
  api.list.mockResolvedValue([project('b')]);
  if (mode === 'offline') api.get.mockRejectedValue(new Error('offline'));
  await Promise.all([state().loadBackendProjects(), state().hydrateHistory()]);
  mod.flushPendingPersist();
  expect(state().history.map(item => item.id)).toEqual(mode === 'returning' ? ['bob-history'] : []);
  expect(state().redoStack).toEqual([]);
  expect(state().canvasHydrated).toBe(mode !== 'offline');
  expect(state().nodes.some(n => n.id === 'a')).toBe(false);
  expect(state().projectStateById.a).toBeUndefined();
  expect(disk.get('cineflow-store-bob')).not.toContain('alice-history');
  expect(disk.get('cineflow-store') ?? '').not.toContain('alice-history');
});

it('ignores late history, canvas and list responses across sessions', async () => {
  let snapshot!: (data: unknown) => void, history!: (data: unknown) => void, list!: (data: unknown) => void;
  api.history.mockImplementationOnce(() => new Promise(resolve => { history = resolve; }));
  api.get.mockImplementationOnce(() => new Promise(resolve => { snapshot = resolve; }));
  api.list.mockImplementationOnce(() => new Promise(resolve => { list = resolve; }));
  const pending = [state().hydrateHistory(), state().switchBackendProject('b'), state().refreshBackendProjects()];
  await vi.waitFor(() => expect(snapshot).toBeTypeOf('function'));
  await mod.bindStorageToUser('bob');
  snapshot(canvas('b')); history([{ id: 'secret' }]); list([project('a')]);
  await Promise.all(pending);
  expect(state().history).toEqual([]);
  expect(state().backendProjects).toEqual([]);
  expect(state().activeBackendProjectId).toBeNull();
  expect(state().canvasHydrated).toBe(false);
});

it.each(['switch', 'create', 'reload'])('clears both undo directions on %s', async action => {
  state().addNode(node('alice-draft')); state().undoCanvas();
  expect(state().redoStack).toHaveLength(1);
  if (action === 'switch') await state().switchBackendProject('b');
  if (action === 'create') { api.create.mockResolvedValue(project('c')); await state().createBackendProject('c'); }
  if (action === 'reload') await state().reloadActiveCanvas();
  state().redoCanvas(); await state().saveCanvasToBackend({ force: true });
  const expected = action === 'switch' ? ['b'] : action === 'create' ? [] : ['a'];
  expect(api.save.mock.calls.at(-1)?.[1].map((n: { id: string }) => n.id)).toEqual(expected);
  expect(state().undoStack).toEqual([]);
  expect(state().redoStack).toEqual([]);
});

it('fetches only the list at home and exactly the selected canvas on open', async () => {
  await mod.bindStorageToUser('bob');
  api.list.mockClear(); api.get.mockClear();
  await state().refreshBackendProjects();
  expect(api.get).not.toHaveBeenCalled();
  await state().switchBackendProject('b');
  expect(api.get).toHaveBeenCalledExactlyOnceWith('b');
  expect(api.list).toHaveBeenCalledTimes(1);
});

it('reuses the session list for direct workspace entry and restores the last project', async () => {
  disk.set('cineflow-store-bob', JSON.stringify({ version: 5, state: { activeBackendProjectId: 'b' } }));
  await mod.bindStorageToUser('bob');
  api.list.mockClear(); api.get.mockClear();
  await state().refreshBackendProjects();
  await state().loadBackendProjects();
  expect(api.list).toHaveBeenCalledTimes(1);
  expect(api.get).toHaveBeenCalledExactlyOnceWith('b');
});

it.each(['late save','late reload','late create'])('discards %s even if the next account opens the same project', async action => {
  let finish!: (value: unknown) => void;
  const request = new Promise(resolve => { finish = resolve; });
  if (action === 'late save') api.save.mockReturnValueOnce(request);
  if (action === 'late reload') api.get.mockReturnValueOnce(request);
  if (action === 'late create') api.create.mockReturnValueOnce(request);
  const old = action === 'late save' ? state().saveCanvasToBackend({force:true})
    : action === 'late reload' ? state().reloadActiveCanvas() : state().createBackendProject('secret');
  if (action === 'late create') await vi.waitFor(() => expect(api.create).toHaveBeenCalled());
  await mod.bindStorageToUser('bob');
  await state().loadBackendProjects();
  finish(action === 'late create' ? project('private') : {...canvas('private'), version: 42});
  await old;
  expect(state().activeBackendProjectId).toBe('a');
  expect(state().canvasRevision).toBe(1);
  expect(state().nodes[0].id).toBe('a');
  expect(state().canvasSaveStatus).toBe('saved');
  expect(state().hasUnsavedCanvasChanges()).toBe(false);
});

it('keeps a project switch atomic while a second click is rejected', async () => {
  let finish!: (value: unknown) => void;
  api.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = state().switchBackendProject('b');
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  expect(await state().switchBackendProject('a')).toBe(false);
  state().addNode(node('during-fetch'));
  finish(canvas('b'));
  expect(await pending).toBe(true);
  expect(state().activeBackendProjectId).toBe('b');
  expect(api.save.mock.calls.at(-1)?.[1].map((n: {id: string}) => n.id)).toContain('during-fetch');
});
