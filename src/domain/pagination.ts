import { gitObjectPattern, type SnapshotQuery } from '../git/contracts.js';
import { AxbusError } from '../errors.js';

export interface PageQuery extends SnapshotQuery {
  cursor?: string;
  limit: number;
}

type Position = { commit: string; after: string; since?: string };

const cursorHint = 'Copy next_cursor from the prior call and keep its project, branch, and channel or prefix; to restart, omit cursor.';
export function readCursor(query: PageQuery, collection: string, filter: string, since?: string): Position | undefined {
  if (!query.cursor) return;
  let value: unknown;
  try { value = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')); }
  catch { throw new AxbusError('INVALID_CURSOR', 'Invalid pagination cursor', cursorHint); }
  if (!Array.isArray(value) || value.length !== 8) throw new AxbusError('INVALID_CURSOR', 'Invalid pagination cursor', cursorHint);
  const [version, kind, project, branch, key, commit, after, previous] = value;
  if (version !== 1 || kind !== collection || project !== query.project || branch !== query.branch || key !== filter ||
      (query.at !== undefined && query.at !== commit) || (since !== undefined && since !== previous)) {
    throw new AxbusError('INVALID_CURSOR', 'Pagination cursor scope or snapshot does not match the request', cursorHint);
  }
  if (typeof commit !== 'string' || !gitObjectPattern.test(commit) || typeof after !== 'string' ||
      (previous !== null && (typeof previous !== 'string' || !gitObjectPattern.test(previous)))) {
    throw new AxbusError('INVALID_CURSOR', 'Invalid pagination cursor', cursorHint);
  }
  return { commit, after, since: previous === null ? undefined : previous };
}

export function page<T>(items: T[], key: (item: T) => string, query: PageQuery,
  scope: { collection: string; filter: string; commit: string; since?: string; after?: string }) {
  let start = 0;
  if (scope.after !== undefined) {
    start = items.findIndex((item) => key(item) === scope.after) + 1;
    if (!start) throw new AxbusError('INVALID_CURSOR', 'Pagination cursor position is not on this snapshot', cursorHint);
  }
  const end = start + query.limit;
  const nextCursor = end < items.length ? Buffer.from(JSON.stringify([
    1, scope.collection, query.project, query.branch, scope.filter, scope.commit, key(items[end - 1]), scope.since ?? null,
  ])).toString('base64url') : null;
  return { items: items.slice(start, end), nextCursor };
}
