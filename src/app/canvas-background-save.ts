/** A hidden document has its own save queue. flush() joins any PUT already
 * running, then drains edits made during that PUT before allowing navigation.
 * A failed attempt leaves the latest edit queued for an explicit retry. */
export function createBackgroundSave(save: () => Promise<boolean>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<boolean> | undefined;
  let dirty = false;
  const flush = async (): Promise<boolean> => {
    clearTimeout(timer);
    while (dirty || active) {
      if (!active) {
        dirty = false;
        active = save().then(ok => {
          if (!ok) dirty = true;
          return ok;
        }).finally(() => { active = undefined; });
      }
      if (!await active) return false;
    }
    return true;
  };
  return {
    pending: () => dirty || Boolean(active),
    flush,
    schedule() {
      dirty = true;
      clearTimeout(timer);
      timer = setTimeout(() => { void flush(); }, 1500);
    },
    dispose() { clearTimeout(timer); dirty = false; },
  };
}
