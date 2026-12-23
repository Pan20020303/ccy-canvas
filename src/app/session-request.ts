import { taskAccountSession } from './task-events';

/** Share concurrent reads only inside the session that started them. Mutations
 * and subsequent refreshes must never read a completed request from a cache. */
export function sessionRequest<T>(request: () => Promise<T>) {
  let pending: { epoch: number; promise: Promise<T> } | undefined;
  return () => {
    const epoch = taskAccountSession();
    if (pending?.epoch === epoch) return pending.promise;
    const promise = request().finally(() => {
      if (pending?.promise === promise) pending = undefined;
    });
    pending = { epoch, promise };
    return promise;
  };
}
