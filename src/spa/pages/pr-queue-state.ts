import type { PrQueueStateFilter } from "../components/PrQueueStream";

/** Persisted view state for one scoped PR queue. */
export type PrQueueViewState = {
  stateFilter: PrQueueStateFilter;
  query: string;
  activeKey: string | null;
  repoFilter: string;
  scrollTop: number | null;
};

const STORAGE_KEY = "mstar.inspector.pr-queue-state";

type QueueStateStore = Record<string, Partial<PrQueueViewState>>;

let memoryFallback: QueueStateStore = {};

function storage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage !== undefined) {
      return window.sessionStorage;
    }
  } catch {
    // Sandboxed frames refuse sessionStorage access; fall back to memory.
  }
  return null;
}

function readStore(): QueueStateStore {
  const store = storage();
  if (store === null) return memoryFallback;
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as QueueStateStore) : {};
  } catch {
    return {};
  }
}

function writeStore(store: QueueStateStore): void {
  const target = storage();
  if (target === null) {
    memoryFallback = store;
    return;
  }
  try {
    target.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    memoryFallback = store;
  }
}

export function readQueueView(scopeKey: string): Partial<PrQueueViewState> {
  const entry = readStore()[scopeKey];
  return typeof entry === "object" && entry !== null ? entry : {};
}

export function patchQueueView(scopeKey: string, patch: Partial<PrQueueViewState>): void {
  const store = readStore();
  store[scopeKey] = { ...(store[scopeKey] ?? {}), ...patch };
  writeStore(store);
}

/** Used on scope/workspace switch: clears every scope so no view state leaks across. */
export function clearQueueView(): void {
  writeStore({});
}
