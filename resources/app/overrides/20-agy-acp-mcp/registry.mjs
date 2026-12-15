import path from 'node:path';

const registry = new Map();
let primaryController = null;

function keyOf(dataDir) {
  return path.resolve(String(dataDir || '.'));
}

export function registerController(dataDir, controller) {
  registry.set(keyOf(dataDir), controller);
  primaryController = controller;
}

export function getController(dataDir) {
  return registry.get(keyOf(dataDir)) ?? null;
}

export function getPrimaryController() {
  return primaryController;
}

export function unregisterController(dataDir, controller) {
  const key = keyOf(dataDir);
  if (!controller || registry.get(key) === controller) {
    registry.delete(key);
  }
  if (!controller || primaryController === controller) {
    const remaining = [...registry.values()];
    primaryController = remaining.length > 0 ? remaining[remaining.length - 1] : null;
  }
}
