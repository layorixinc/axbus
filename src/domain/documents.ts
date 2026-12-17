import { objectId, type BranchScope, type SnapshotQuery, type VersionedStorage } from '../git/contracts.js';
import { AxbusError } from '../errors.js';
import { page, readCursor, type PageQuery } from './pagination.js';
import { body, documentPath, fileId, json } from './validation.js';

type Collection = 'memory' | 'data';
type DocumentInput = BranchScope & { path: string; body: string; expected_revision: string | null; source_message?: string; source_commit?: string };

export class Documents {
  constructor(private storage: VersionedStorage) {}

  put(kind: Collection, input: DocumentInput) {
    const path = `${kind}/${documentPath(input.path)}`;
    const expected = input.expected_revision === null ? null : objectId(input.expected_revision);
    if (input.source_message) fileId(input.source_message);
    if (input.source_commit) objectId(input.source_commit);
    const text = kind === 'memory'
      ? json({ body: body(input.body), source_message: input.source_message, source_commit: input.source_commit })
      : body(input.body);
    return this.storage.write({ project: input.project, branch: input.branch, path, summary: `${kind}: ${input.path}`,
      revise: (current) => {
        if (current?.text !== text && (current?.revision ?? null) !== expected) {
          throw new AxbusError('CONFLICT', 'Document revision conflict', `Call ${kind === 'memory' ? 'recall' : 'get_data'} again and use its revision as expected_revision. Use null only to create a new path.`);
        }
        return text;
      },
    });
  }

  async list(kind: Collection, input: PageQuery & { prefix?: string }) {
    const { project, branch } = input;
    const prefix = input.prefix === undefined ? '' : documentPath(input.prefix);
    const position = readCursor(input, kind, prefix);
    const { commit, sync } = await this.storage.view({ ...input, at: position?.commit ?? input.at });
    if (!commit) throw new AxbusError('NOT_FOUND', `Branch not found: ${project}/${branch}`, 'Call list_branches; use init if the project has not been created.');
    const entries = (await this.storage.entries(commit, prefix ? `${kind}/${prefix}` : kind))
      .map(({ path, revision }) => ({ path: path.slice(kind.length + 1), revision }))
      .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const { items, nextCursor } = page(entries, (entry) => entry.path, input, {
      collection: kind, filter: prefix, commit, after: position?.after,
    });
    const result = { project, branch, commit, next_cursor: nextCursor, sync };
    return kind === 'memory' ? { ...result, notes: items } : { ...result, entries: items };
  }

  async get(kind: Collection, input: SnapshotQuery & { path: string }) {
    const path = `${kind}/${documentPath(input.path)}`;
    const { commit, sync } = await this.storage.view(input);
    const { project, branch } = input;
    if (!commit) throw new AxbusError('NOT_FOUND', `Branch not found: ${project}/${branch}`, 'Call list_branches; use init if the project has not been created.');
    const file = await this.storage.file(commit, path);
    if (!file) throw new AxbusError('NOT_FOUND', `Document not found in the observed snapshot: ${input.path}`, `Call ${kind === 'memory' ? 'list_memory' : 'list_data'} at the same project, branch, and snapshot to get a valid path.`);
    if (kind === 'data') return { project, branch, path: input.path, body: file.text, commit, revision: file.revision, sync };
    const memory: unknown = JSON.parse(file.text);
    if (typeof memory !== 'object' || memory === null || !('body' in memory) || typeof memory.body !== 'string') {
      throw new Error(`Invalid stored memory: ${input.path}`);
    }
    return {
      project, branch, path: input.path, body: memory.body, commit, revision: file.revision, sync,
      source_message: 'source_message' in memory ? memory.source_message : undefined,
      source_commit: 'source_commit' in memory ? memory.source_commit : undefined,
    };
  }
}
