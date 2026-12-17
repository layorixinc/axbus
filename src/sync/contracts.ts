export type RefreshPolicy = 'cached' | 'fresh';

/** The Git storage layer owns transport and refspecs; the cache owns when they run. */
export interface CacheBackend {
  initialize(): Promise<void>;
  fetch(): Promise<void>;
}

/** Public metadata for the remote observation behind a read result. */
export interface SyncStatus {
  source: 'remote' | 'cache' | 'snapshot';
  fetched_at: string | null;
  stale: boolean;
  retry_at?: string;
}
