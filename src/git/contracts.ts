import type { SyncStatus } from '../sync/contracts.js';

export const DEFAULT_PROJECT = 'axbus';

export interface BranchScope {
  project: string;
  branch: string;
}

export interface SnapshotQuery extends BranchScope {
  at?: string;
  fresh?: boolean;
}

export interface SnapshotView {
  commit: string | null;
  sync: SyncStatus;
}

export interface StoredFile {
  revision: string;
  text: string;
}

export interface FileChange extends BranchScope {
  path: string;
  summary: string;
  revise(current: StoredFile | undefined, tip: string | null): string | Promise<string>;
}

export interface PublicationWarning {
  code: 'CACHE_UPDATE_FAILED';
  stage: 'cache';
  hint: string;
}

export type Publication = {
  project: string;
  branch: string;
  commit: string;
  revision: string;
  unchanged: boolean;
  outcome: 'published' | 'none';
  warnings?: PublicationWarning[];
};

/** Storage port for messages and documents. Paths must be validated repository-relative paths. */
export interface VersionedStorage {
  view(query: SnapshotQuery): Promise<SnapshotView>;
  file(commit: string | null, path: string): Promise<StoredFile | undefined>;
  originalFile(commit: string, path: string): Promise<StoredFile | undefined>;
  entries(commit: string, directory: string): Promise<Array<{ path: string; revision: string }>>;
  arrivalOrder(commit: string, directory: string): Promise<string[]>;
  listFiles(commit: string, directory: string, since?: string): Promise<string[]>;
  write(change: FileChange): Promise<Publication>;
}

export const gitObjectPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export function objectId(value: string) {
  if (!gitObjectPattern.test(value)) throw new Error('Invalid Git object ID');
  return value;
}
