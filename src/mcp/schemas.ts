import { z } from 'zod';
import { DEFAULT_PROJECT, gitObjectPattern } from '../git/contracts.js';
import { documentPathPattern, isBody, messageId, slugPattern } from '../domain/validation.js';

export function toolSchemas(defaultProject = DEFAULT_PROJECT) {
  const slug = z.string().regex(slugPattern, 'Use 1–64 lowercase letters, digits, underscores or hyphens; start and end with a letter or digit.');
  const oid = z.string().regex(gitObjectPattern, 'Use the full lowercase Git commit or revision SHA from a previous tool result.');
  const uuid = z.string().regex(messageId, 'Use a lowercase UUID, for example 923a026c-942c-4a1e-a011-0d36d0e762af.');
  const path = z.string().max(240).regex(documentPathPattern, 'Use a relative lowercase path such as cache/decision.md, without .. or a leading slash.');
  const body = z.string().max(65536).refine(isBody, 'Provide non-empty text of at most 64 KiB (UTF-8), without NUL.');
  const project = slug.default(slug.parse(defaultProject)).describe('Project name from list_projects. Omit to use the configured default.');
  const branch = slug.default('main').describe('Branch name from list_branches. Omit to use main.');
  const channel = slug.describe('Channel name from list_channels (or a new name when sending). Do not include #.');
  const freshness = { fresh: z.boolean().optional().describe('Use JSON true to fetch the latest state; omit to allow caching.') };
  const snapshot = { project, branch, at: oid.optional().describe('Optional exact commit from a prior result.'), ...freshness };
  const paged = {
    ...snapshot,
    cursor: z.string().max(2048).regex(/^[a-zA-Z0-9_-]+$/, 'Copy next_cursor from the previous page verbatim.').optional(),
    limit: z.number().int().min(1).max(100).default(20).describe('Page length as a JSON integer from 1 to 100.'),
  };
  const message = { project, branch, channel, id: uuid, body };
  const expected_revision = oid.nullable().describe('Use null to create a document, or the revision from recall or get_data to replace one.');
  const doc = { project, branch, path, body, expected_revision };
  const docList = z.strictObject({ ...paged, prefix: path.optional().describe('Optional directory or exact relative path; repeat it on subsequent pages.') });
  const viewDoc = z.strictObject({ ...snapshot, path });
  return {
    init: z.strictObject({ project, legacy_commit: oid.optional().describe('Only for migrating reviewed legacy axbus/main into the axbus project.') }),
    list_projects: z.strictObject(freshness),
    list_branches: z.strictObject({ project, ...freshness }),
    list_channels: z.strictObject(snapshot),
    list_memory: docList,
    publication_status: z.strictObject({ project, branch, commit: oid.describe('The candidate_commit returned by PUBLISH_UNKNOWN, or a previously published commit.') }),
    list_data: docList,
    send: z.strictObject({ ...message, reply_to: uuid.optional().describe('Message ID in the same project, branch, and channel.') }),
    edit_message: z.strictObject({ ...message, expected_revision: oid }),
    read: z.strictObject({ ...paged, channel, since: oid.optional().describe('The commit from the last fully read snapshot. Omit with cursor to reuse its since.') }),
    remember: z.strictObject({ ...doc, source_message: uuid.optional(), source_commit: oid.optional() }),
    recall: viewDoc,
    put_data: z.strictObject(doc),
    get_data: viewDoc,
    fork: z.strictObject({ project, branch: slug, source: branch, source_commit: oid }),
    diff: z.strictObject({ project, base: branch, head: slug, mode: z.enum(['branch', 'snapshot']).default('branch'), ...freshness }),
    merge: z.strictObject({ project, target: branch, source: slug, target_commit: oid, source_commit: oid }),
  };
}
