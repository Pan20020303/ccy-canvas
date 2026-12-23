import type { Node } from '@xyflow/react';
import { batchTasksByNodeIds, getTask, listActiveTasks, type TaskItem } from './api/tasks';
import { isActiveGenerationTask, publishTaskUpdate, taskAccountSession } from './task-events';

type Canvas = {
  activeBackendProjectId: string | null;
  activeProjectId: string;
  activeSpaceId: string;
  activeSpaceType: string;
  canvasHydrated: boolean;
  nodes: Node[];
};
type View = () => Canvas;
type TaskEventPayload = Partial<TaskItem> & { task_id: string; node_id: string; status: string };
const CLOCK_SKEW = 10_000;
const SUBMISSION_WINDOW = 16 * 60_000;

export function matchesRunWindow(node: Node, task: TaskItem, allowLegacyEvent = false) {
  const data = node.data;
  if (data.taskId) return data.taskId === task.id;
  if (['done', 'cancelled', 'error'].includes(String(data.status))) return false;
  const running = data.status === 'running' || data.status === 'generating' || data.queuedAfterTimeout === true;
  if (!running && (data.url || data.content || data.mediaTaskId)) return false;
  const created = Date.parse(task.created_at);
  const started = Number(data.runningStartedAt);
  if (!Number.isFinite(created)) return allowLegacyEvent && (!(started > 0) || data.queuedAfterTimeout === true);
  if (started > 0) {
    const tolerance = !task.project_id && data.depthVideo === true ? SUBMISSION_WINDOW : CLOCK_SKEW;
    return created >= started - tolerance && created <= started + SUBMISSION_WINDOW;
  }
  return created >= Date.now() - SUBMISSION_WINDOW && created <= Date.now() + CLOCK_SKEW;
}

/** Exact task bindings win irrespective of result order. An unbound node
 * considers only candidates from this project and its own submission window. */
export function matchActiveTasks(canvas: Canvas, tasks: TaskItem[]): Map<string, TaskItem> {
  const nodes = new Map(canvas.nodes.map(node => [node.id, node]));
  const chosen = new Map<string, TaskItem>();
  for (const task of tasks) {
    const node = nodes.get(task.node_id);
    if (!node || !task.id || !isActiveGenerationTask(task.status)) continue;
    if (task.project_id ? task.project_id !== canvas.activeBackendProjectId : node.data.taskId !== task.id) continue;
    if (['done', 'cancelled', 'error'].includes(String(node.data.status))) continue;
    if (!matchesRunWindow(node, task)) continue;
    const prior = chosen.get(task.node_id);
    if (!prior || Date.parse(task.created_at) > Date.parse(prior.created_at)) chosen.set(task.node_id, task);
  }
  return chosen;
}

function needsLookup(node: Node) {
  const d = node.data;
  if (d.status === 'cancelled' || (node.type === 'textNode' && !d.taskId)) return false;
  return d.status === 'running' || d.status === 'generating' || d.queuedAfterTimeout === true ||
    Boolean(d.taskId && !d.url && !d.content && d.status !== 'error');
}

function contextKey(view: Canvas) {
  return JSON.stringify([taskAccountSession(), view.activeSpaceId, view.activeSpaceType, view.activeProjectId, view.activeBackendProjectId]);
}

async function poll(view: View, key: string) {
  const canvas = view();
  const current = () => contextKey(view()) === key;
  const exact = new Set<string>();
  const missing: string[] = [];
  for (const node of canvas.nodes) {
    if (!needsLookup(node)) continue;
    const id = node.data.taskId;
    if (id && typeof id === 'string') exact.add(id);
    else missing.push(node.id);
  }
  const precise = async (id: string) => {
    const task = await Promise.resolve(getTask(id)).catch(() => null);
    if (current() && task?.id === id && task.node_id) publishTaskUpdate(task);
  };
  const tasks = [...exact].map(precise);
  const batch = async (ids: string[]) => {
    const rows = await Promise.resolve(batchTasksByNodeIds(ids, canvas.activeBackendProjectId ?? undefined))
      .catch(() => null);
    if (!current() || !Array.isArray(rows)) return;
    await Promise.all(rows.map(async task => {
      if (!task?.id || !ids.includes(task.node_id)) return;
      // Legacy batch rows omit project scope and all but the first result.
      // Resolve a full task before completing the node and ending polling.
      if (!task.project_id || (task.service_type === 'image' && task.status === 'success' && !task.result_urls?.length)) {
        await precise(task.id);
      } else if (current()) publishTaskUpdate(task);
    }));
  };
  for (let i = 0; i < missing.length; i += 200) tasks.push(batch(missing.slice(i, i + 200)));
  await Promise.all(tasks);
}

/** One subscription per account. Closing it invalidates pending reads as
 * well as any EventSource callbacks queued before the browser closed it. */
export function createTaskRecovery(views: () => View[], onBindings: (bindings: Map<string, TaskItem>) => void) {
  let ticker: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let source: EventSource | undefined;
  let epoch = -1;
  const pending = new Map<string, TaskItem>();
  const polling = new Set<string>();
  function startPolling() {
    if (ticker) return;
    ticker = setInterval(() => {
      for (const view of views()) {
        const key = contextKey(view());
        if (polling.has(key)) continue;
        polling.add(key);
        void poll(view, key).finally(() => polling.delete(key));
      }
    }, 8000);
  }
  function connect() {
    if (source || epoch !== taskAccountSession()) return;
    const origin = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '');
    let stream: EventSource;
    try { stream = new EventSource(origin + '/api/app/tasks/stream', { withCredentials: true }); }
    catch { return; }
    source = stream;
    stream.onmessage = message => {
      if (source !== stream || epoch !== taskAccountSession()) return;
      let event: TaskEventPayload;
      try { event = JSON.parse(message.data); } catch { return; }
      if (!event?.task_id || !event.node_id || !event.status) return;
      pending.delete(event.task_id);
      publishTaskUpdate({
        service_type: '', model: '', result_url: '', error_msg: '', duration_ms: 0, created_at: '',
        ...event, id: event.task_id,
      });
    };
    stream.onerror = () => {
      if (source !== stream || epoch !== taskAccountSession()) return;
      stream.close();
      source = undefined;
      retry = setTimeout(connect, 5000);
    };
  }
  function bind(canvas: Canvas) {
    if (!canvas.canvasHydrated || !pending.size || epoch !== taskAccountSession()) return;
    const candidates = [...pending.values()].filter(task => !task.project_id || task.project_id === canvas.activeBackendProjectId);
    // Consume this project's old candidates even when the node has already
    // moved on. They must not bind later if the user starts a fresh run.
    for (const task of candidates) pending.delete(task.id);
    const matched = matchActiveTasks(canvas, candidates);
    if (matched.size) onBindings(matched);
  }
  function start(view: View) {
    epoch = taskAccountSession();
    const started = epoch;
    startPolling();
    connect();
    void Promise.resolve(listActiveTasks()).then(rows => {
      if (started !== epoch || epoch !== taskAccountSession() || !Array.isArray(rows)) return;
      for (const task of rows) pending.set(task.id, task);
      bind(view());
    }).catch(() => { /* exact task polling still covers known jobs */ });
  }
  function stop() {
    epoch = -1;
    clearInterval(ticker);
    clearTimeout(retry);
    ticker = undefined;
    pending.clear();
    polling.clear();
    source?.close();
    source = undefined;
  }
  return { start, startPolling, stop, bind };
}
