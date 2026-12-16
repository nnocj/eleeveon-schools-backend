/** A short-lived per-operation snapshot, never a global permission cache.
 * Re-read after at most 25 uses or one second. No rejected promises retained.
 * Final download authorization checks remain independent of this helper.
 */
export function createBatchScopeReader<T>(read: () => Promise<T>, now = Date.now): () => Promise<T> {
  let value: Promise<T> | undefined;
  let loadedAt = 0;
  let uses = 0;
  return async () => {
    if (!value || uses >= 25 || now() - loadedAt >= 1000 || now() < loadedAt) {
      loadedAt = now(); uses = 0;
      const pending = Promise.resolve().then(read);
      value = pending;
      pending.catch(() => { if (value === pending) value = undefined; });
    }
    uses++;
    return value;
  };
}
