interface CacheEntry<T> {
  savedAt: number;
  data: T;
}

const CACHE_PREFIX = "tempad_cache_v1::";
const MAX_CACHE_KEYS = 24;

function getSafeStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readDeviceCache<T>(key: string, maxAgeMs: number): T | null {
  const storage = getSafeStorage();
  if (!storage) return null;

  try {
    const raw = storage.getItem(`${CACHE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CacheEntry<T>;
    if (!parsed || typeof parsed.savedAt !== "number") return null;
    if (Date.now() - parsed.savedAt > maxAgeMs) {
      storage.removeItem(`${CACHE_PREFIX}${key}`);
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

export function writeDeviceCache<T>(key: string, data: T): void {
  const storage = getSafeStorage();
  if (!storage) return;

  const fullKey = `${CACHE_PREFIX}${key}`;
  const entry: CacheEntry<T> = { savedAt: Date.now(), data };

  try {
    storage.setItem(fullKey, JSON.stringify(entry));
    pruneOldEntries(storage);
  } catch {
    try {
      clearDeviceCacheByPrefix("");
      storage.setItem(fullKey, JSON.stringify(entry));
    } catch {
      // Abaikan
    }
  }
}

export function clearDeviceCacheByPrefix(prefix: string): void {
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    const targetPrefix = `${CACHE_PREFIX}${prefix}`;
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(targetPrefix)) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      storage.removeItem(k);
    }
  } catch {
    // Abaikan
  }
}

function pruneOldEntries(storage: Storage): void {
  const entries: Array<{ key: string; savedAt: number }> = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (!k || !k.startsWith(CACHE_PREFIX)) continue;
    try {
      const parsed = JSON.parse(storage.getItem(k) || "{}") as {
        savedAt?: number;
      };
      entries.push({ key: k, savedAt: Number(parsed.savedAt ?? 0) });
    } catch {
      entries.push({ key: k, savedAt: 0 });
    }
  }

  if (entries.length <= MAX_CACHE_KEYS) return;
  entries.sort((a, b) => a.savedAt - b.savedAt);
  const removeCount = entries.length - MAX_CACHE_KEYS;
  for (let i = 0; i < removeCount; i += 1) {
    storage.removeItem(entries[i].key);
  }
}
