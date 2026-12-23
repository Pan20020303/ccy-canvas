// Immutable scene snapshots. Record the first change immediately, then
// coalesce successive edits to the same property during a slider gesture.
export class DirectorHistory<T extends object> {
  private past: T[] = [];
  private future: T[] = [];
  private lastKey = '';
  private lastAt = 0;

  constructor(private current: T) {}

  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }

  record(next:T, now = performance.now()) {
    const changes = (Object.keys(next) as (keyof T)[]).filter(k => next[k] !== this.current[k]);
    if (!changes.length) return false;
    const field = changes[0];
    const key = changes.length === 1 ? gestureKey(String(field),this.current[field],next[field]) : '';
    if (!key || key !== this.lastKey || now - this.lastAt >= 350) {
      this.past.push(this.current);
      if (this.past.length > 50) this.past.shift();
    }
    this.lastKey = key;
    this.lastAt = now;
    this.current = next;
    this.future = [];
    return true;
  }

  undo() { return this.move(this.past,this.future); }
  redo() { return this.move(this.future,this.past); }

  private move(from:T[], to:T[]) {
    const value = from.pop();
    if (value) {
      to.push(this.current);
      this.current = value;
      this.lastKey = '';
    }
    return value;
  }
}

function gestureKey(field: string, prev: unknown, next: unknown): string {
  if (Array.isArray(prev) && Array.isArray(next) && prev.length === next.length) {
    const indices = next.map((v,i)=>v===prev[i] ? -1 : i).filter(i=>i>=0);
    if (indices.length !== 1) return '';
    const i = indices[0];
    if (!next[i]?.id || prev[i]?.id !== next[i].id) return '';
    return gestureKey(field + '.' + next[i].id, prev[i], next[i]);
  }
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return '';
  const a = prev as Record<string,unknown>, b = next as Record<string,unknown>;
  const keys = Object.keys(b).filter(k => a[k] !== b[k]);
  if (keys.length !== 1) return '';
  const k = keys[0];
  const key = field + '.' + k;
  if (k === 'motion' || k === 'pose' || k === 'travel') return gestureKey(key,a[k],b[k]);
  if (typeof b[k] === 'number' || k === 'label' || k === 'color' || Array.isArray(b[k])) return key;
  return '';
}
