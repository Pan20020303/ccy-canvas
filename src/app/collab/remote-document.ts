import type { Edge, Node } from '@xyflow/react';
import type { CanvasData } from '../api/projects';
import type { Group } from '../store';
import { retainCanvasArrayToken } from '../canvas-document-token';

export type Document = { nodes: Node[]; edges: Edge[]; groups: Group[] };
export type CanvasDelta = {
  nodesUpsert?: Node[];
  nodesRemove?: string[];
  edgesUpsert?: Edge[];
  edgesRemove?: string[];
  groupsUpsert?: Group[];
  groupsRemove?: string[];
};

type SyncState = Document & {
  activeBackendProjectId: string | null;
  canvasRevision: number;
  canvasHydrated: boolean;
  backendSyncing: boolean;
  canvasSaveConflict: boolean;
  canvasSaveStatus: string;
  activeRun: unknown;
  hasUnsavedCanvasChanges: () => boolean;
};

/** Never advance the CAS base for a document the user is editing. In that
 * case the regular save and recovery path will handle a real conflict. */
export function canAcceptRemote(state: SyncState, project: string) {
  return state.activeBackendProjectId === project && state.canvasHydrated && !state.backendSyncing &&
    !state.canvasSaveConflict && state.canvasSaveStatus !== 'saving' && !state.activeRun &&
    !state.hasUnsavedCanvasChanges() && !state.nodes.some(node => node.dragging || node.resizing);
}

function merge<T extends { id: string }>(current: T[], remove?: string[], upsert?: T[]) {
  if (!remove?.length && !upsert?.length) return current;
  const result = new Map(current.map(item => [item.id, item]));
  for (const id of remove ?? []) result.delete(id);
  for (const item of upsert ?? []) result.set(item.id, item);
  return [...result.values()];
}

function preserveInteraction(current: Document, incoming: Node[]) {
  const local = new Map(current.nodes.map(node => [node.id, node]));
  return incoming.map(node => {
    const prev = local.get(node.id);
    if (!prev) return node;
    return { ...node, selected: prev.selected, measured: prev.measured,
      width: node.width ?? prev.width, height: node.height ?? prev.height };
  });
}

export function mergeRemoteDelta(state: Document, delta: CanvasDelta, sanitizeEdges: (edges: Edge[]) => Edge[]): Document {
  const nodes = merge(state.nodes, delta.nodesRemove, preserveInteraction(state, delta.nodesUpsert ?? []));
  const edges = sanitizeEdges(merge(state.edges, delta.edgesRemove, delta.edgesUpsert));
  const groups = merge(state.groups, delta.groupsRemove, delta.groupsUpsert);
  // Remote changes affect rendering only, never the local edit sequence.
  retainCanvasArrayToken(state.nodes, nodes);
  retainCanvasArrayToken(state.edges, edges);
  retainCanvasArrayToken(state.groups, groups);
  return { nodes, edges, groups };
}

export function confirmedRemoteDocument(state: SyncState, canvas: CanvasData, project: string, minVersion: number,
  normalizeNodes: (nodes: Node[]) => Node[], sanitizeEdges: (edges: Edge[]) => Edge[]): Document | undefined {
  if (!canAcceptRemote(state, project) || !canvas || canvas.project_id !== project ||
    !Number.isSafeInteger(canvas.version) || canvas.version < minVersion || canvas.version <= state.canvasRevision ||
    !Array.isArray(canvas.nodes) || !Array.isArray(canvas.edges)) return;
  return {
    nodes: preserveInteraction(state, normalizeNodes(canvas.nodes as Node[])),
    edges: sanitizeEdges(canvas.edges as Edge[]),
    groups: Array.isArray(canvas.groups) ? canvas.groups as Group[] : [],
  };
}
