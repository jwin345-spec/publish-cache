import type { CacheEntry } from '../../src/index.js';

export function entry<V>(value: V, tags: string[], storedAt = Date.now()): CacheEntry<V> {
  return {
    value,
    tags,
    storedAt,
    freshUntil: storedAt + 1000,
    staleWhileRevalidateUntil: storedAt + 2000,
    staleIfErrorUntil: storedAt + 3000,
  };
}

export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
