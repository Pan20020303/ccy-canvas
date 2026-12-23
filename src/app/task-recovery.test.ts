import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskItem } from './api/tasks';
import { createTaskRecovery, matchActiveTasks } from './task-recovery';
import { subscribeTaskUpdates } from './task-events';

const api = vi.hoisted(() => ({ active: vi.fn(), batch: vi.fn(), getTask: vi.fn() }));
vi.mock('./api/tasks', () => ({listActiveTasks: api.active, batchTasksByNodeIds: api.batch, getTask: api.getTask}));
const now = Date.parse('2026-12-19T12:00:00Z');
const task = (id: string, seconds: number): TaskItem => ({
  id, node_id: 'node', project_id: 'project', created_at: new Date(now + seconds * 1000).toISOString(),
  service_type:'image', model:'model', status:'running', result_url:'', error_msg:'', duration_ms:0,
});
const view = (data: Record<string, unknown>) => ({
  activeBackendProjectId: 'project', activeProjectId: 'project', activeSpaceId:'space', activeSpaceType:'personal',
  canvasHydrated:true, nodes:[{ id:'node', type:'imageNode', position:{x:0,y:0}, data }],
});

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); vi.resetAllMocks(); });
afterEach(() => { vi.useRealTimers(); });

describe('task recovery ownership', () => {
  const newer = task('new', -1), older = task('old', -4);
  const running = { status:'running', runningStartedAt:now - 5000 };
  it('respects the exact job across both orders and never substitutes another binding', () => {
    for (const rows of [[newer, older], [older, newer]]) {
      expect(matchActiveTasks(view({...running, taskId:'new'}), rows).get('node')?.id).toBe('new');
      expect(matchActiveTasks(view({...running, taskId:'old'}), rows).get('node')?.id).toBe('old');
      expect(matchActiveTasks(view({...running, taskId:'missing'}), rows).size).toBe(0);
      expect(matchActiveTasks(view(running), rows).get('node')?.id).toBe('new');
    }
  });
  it('rejects stale or foreign jobs and completed, cancelled or failed nodes', () => {
    expect(matchActiveTasks(view(running), [task('old', -300), {...newer, project_id:'copy'}]).size).toBe(0);
    for (const status of ['done','cancelled','error']) {
      expect(matchActiveTasks(view({status, taskId:'new', url:'latest.png'}), [newer, older]).size).toBe(0);
    }
  });
  it('retains pending recovery for slow first loads and keeps copied project bindings separate', async () => {
    api.active.mockResolvedValue([newer, older, {...newer, project_id:'copy', id:'other'}]);
    const applied: string[] = [];
    const recovery = createTaskRecovery(() => [], bindings => applied.push(bindings.get('node')!.id));
    recovery.start(() => ({...view(running),canvasHydrated:false}));
    await vi.advanceTimersByTimeAsync(45_000);
    recovery.bind(view(running));
    recovery.bind({...view(running),activeBackendProjectId:'copy'});
    recovery.stop();
    expect(applied).toEqual(['new','other']);
  });
  it('loads complete results before publishing a root-only successful batch row', async () => {
    const urls = ['/a.png','/b.png','/c.png'];
    api.active.mockResolvedValue([]);
    const complete = {...newer, status:'success', result_url:urls[0]};
    api.batch.mockResolvedValue([complete]);
    api.getTask.mockResolvedValue({...complete, result_urls:urls});
    const publish = vi.fn();
    const unsubscribe = subscribeTaskUpdates(publish);
    const recovery = createTaskRecovery(() => [() => view(running)], vi.fn());
    recovery.start(() => view(running));
    await vi.advanceTimersByTimeAsync(8_000);
    recovery.stop(); unsubscribe();
    expect(api.batch).toHaveBeenCalledWith(['node'], 'project');
    expect(api.getTask).toHaveBeenCalledWith('new');
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({result_urls:urls}));
  });
});
