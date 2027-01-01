// Read-only, in-process bridge from the immune module to the ENV card.
// The immune plugin publishes a tiny snapshot provider per tracked session;
// ENV only ever reads the derived summary (counts, tool names, blocked state,
// remaining seconds) and never sees argument hashes, arguments or error text.
// Nothing here is persisted; a missing provider simply yields no cue.

// A session may have more than one registered provider (for example if an
// immune plugin instance is reloaded while an older one is still disposing).
// Each registration gets its own disposer that removes only that provider;
// reads prefer the most recent provider that yields a summary.
const providers = new WeakMap();

export function registerScarSense(session, provider) {
  if (!session || typeof session !== 'object' || typeof provider !== 'function') return undefined;
  const list = providers.get(session) || [];
  list.push(provider);
  providers.set(session, list);
  let active = true;
  return () => {
    if (!active) return false;
    active = false;
    const current = providers.get(session);
    if (!current) return false;
    const index = current.lastIndexOf(provider);
    if (index < 0) return false;
    current.splice(index, 1);
    if (current.length === 0) providers.delete(session);
    return true;
  };
}

export function unregisterScarSense(session, provider) {
  if (!session || typeof session !== 'object') return false;
  if (provider === undefined) return providers.delete(session);
  const current = providers.get(session);
  if (!current) return false;
  const index = current.lastIndexOf(provider);
  if (index < 0) return false;
  current.splice(index, 1);
  if (current.length === 0) providers.delete(session);
  return true;
}

export function readScarSense(session) {
  if (!session || typeof session !== 'object') return undefined;
  const list = providers.get(session);
  if (!Array.isArray(list) || list.length === 0) return undefined;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    try {
      const summary = list[index]();
      if (summary && typeof summary === 'object') return summary;
    } catch {
      // A failing provider is skipped; older registrations may still answer.
    }
  }
  return undefined;
}
