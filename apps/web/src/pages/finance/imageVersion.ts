import { useSyncExternalStore } from 'react';

/**
 * Cache buster for goal images: bumped after an upload or delete, so every card that
 * shows the goal loads the new picture (the core sends a private cache header).
 */
const versions = new Map<string, number>();
const listeners = new Set<() => void>();

export function bumpImageVersion(id: string): void {
  versions.set(id, Date.now());
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useImageVersion(id: string): number {
  return useSyncExternalStore(
    subscribe,
    () => versions.get(id) ?? 0,
    () => 0,
  );
}
