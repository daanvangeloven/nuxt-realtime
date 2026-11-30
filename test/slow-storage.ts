import type { Storage } from 'unstorage'

/** Wraps `storage` so every get/set takes 0-5ms, to surface races the in-order memory driver hides. */
export function slowStorage(storage: Storage): Storage {
  const jitter = () => new Promise(resolve => setTimeout(resolve, Math.random() * 5))
  const slow: Storage = Object.create(storage)
  slow.getItem = (async (k: string) => {
    await jitter()
    return storage.getItem(k)
  }) as Storage['getItem']
  slow.setItem = (async (k: string, v: never) => {
    await jitter()
    return storage.setItem(k, v)
  }) as Storage['setItem']
  return slow
}
