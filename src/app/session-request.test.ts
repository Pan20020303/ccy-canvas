import { expect, it, vi } from 'vitest';
import { listProjects } from './api/projects';
import { listAppProviderConfigs } from './api/providerConfigs';
import { invalidateTaskAccountSession } from './task-events';

const get = vi.hoisted(() => vi.fn());
vi.mock('./api/client', async load => ({...await load<object>(),apiClient: { get }}));

it('coalesces overlapping metadata requests per endpoint, never across accounts or after completion', async () => {
  get.mockResolvedValue([]);
  const alice = [listProjects(), listProjects(), listAppProviderConfigs(), listAppProviderConfigs()];
  expect(get).toHaveBeenCalledTimes(2);
  invalidateTaskAccountSession();
  const bob = [listProjects(), listAppProviderConfigs()];
  expect(get).toHaveBeenCalledTimes(4);
  await Promise.all([...alice, ...bob]);
  await listProjects();
  expect(get).toHaveBeenCalledTimes(5);
  expect(get.mock.calls.some(([url]) => url.includes('canvas'))).toBe(false);
});
