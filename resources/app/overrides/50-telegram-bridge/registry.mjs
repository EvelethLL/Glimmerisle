const entriesByLifecycle = new WeakMap();

export function getBridgeState(lifecycle) {
  if (!lifecycle || typeof lifecycle !== 'object') return null;
  let state = entriesByLifecycle.get(lifecycle);
  if (!state) {
    state = {
      dataDir: '',
      config: null,
      bus: null,
      log: console,
      store: null,
      memory: null,
      tgClient: null,
      onProviderEvent: null,
      offConfig: null,
      disposed: false,
    };
    entriesByLifecycle.set(lifecycle, state);
    if (typeof lifecycle.onStop === 'function') {
      lifecycle.onStop(async () => {
        state.disposed = true;
        try { state.offConfig?.(); } catch {}
        state.offConfig = null;
        try { await state.tgClient?.stop?.(); } catch {}
      });
    }
  }
  return state;
}
