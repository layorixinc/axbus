import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CacheBackend, RefreshPolicy } from '../sync/contracts.js';
import { GitCache } from '../sync/git-cache.js';
import { DEFAULT_PROJECT, objectId, type BranchScope, type FileChange, type Publication, type SnapshotQuery,
  type SnapshotView, type StoredFile, type VersionedStorage } from './contracts.js';
import { assertActive, AxbusError } from '../errors.js';
import { publishCommit, type PublishDecision, type PushAttempt } from './publication.js';

const name = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;
type GitResult = { code: number; out: string; err: string };

function identifier(value: string, label: string) {
  if (!name.test(value)) throw new Error(`Invalid ${label}: ${value}`);
  return value;
}
function failure(result: GitResult) {
  return (result.err.trim() || result.out.trim() || `exit ${result.code}`).slice(0, 4000);
}

function receipt(scope: BranchScope, commit: string, decision?: PublishDecision) {
  return { ...scope, commit, unchanged: !decision?.published, outcome: decision?.published ? 'published' as const : 'none' as const,
    ...(decision?.published && decision.warnings ? { warnings: decision.warnings } : {}) };
}

export class GitRepository implements VersionedStorage {
  private readonly requests = new AsyncLocalStorage<AbortSignal | undefined>();
  private readonly backend: CacheBackend = {
    initialize: async () => { await this.git(['init', '--bare', '--template=']); },
    fetch: async () => {
      await this.git(['fetch', '--quiet', '--atomic', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
        '--prune', '--', this.remote, `+refs/heads/${this.namespace}/*:refs/remotes/origin/${this.namespace}/*`]);
    },
  };

  private constructor(private cache: GitCache, private indexDir: string,
    private remote: string, private namespace: string, private agent: string) {}

  static async open(remote: string, namespace: string, agent: string) {
    if (!/^axbus(?:-smoke-[0-9a-f-]{36})?$/.test(namespace)) throw new Error('Invalid AXBUS_NAMESPACE');
    identifier(agent, 'agent ID');
    const cache = await GitCache.open(remote, namespace);
    const indexDir = await mkdtemp(join(tmpdir(), 'axbus-index-'));
    const store = new GitRepository(cache, indexDir, remote, namespace, agent);
    try {
      await cache.initialize(store.backend);
      return store;
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  close() { return rm(this.indexDir, { recursive: true, force: true }); }

  withinRequest<T>(signal: AbortSignal, operation: () => Promise<T>) {
    return this.requests.run(signal, operation);
  }

  private run(args: string[], input?: string): Promise<GitResult> {
    const signal = this.requests.getStore();
    assertActive(signal);
    const { promise, resolve, reject } = Promise.withResolvers<GitResult>();
    const child = execFile('git', ['-c', 'protocol.ext.allow=never', '-c', 'commit.gpgsign=false', ...args], {
      cwd: this.cache.directory, windowsHide: true, timeout: 25_000, maxBuffer: 8 * 1024 * 1024, signal,
      env: {
        ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
        GIT_INDEX_FILE: join(this.indexDir, 'index'),
        GIT_AUTHOR_NAME: this.agent, GIT_AUTHOR_EMAIL: `${this.agent}@axbus.invalid`,
        GIT_COMMITTER_NAME: this.agent, GIT_COMMITTER_EMAIL: `${this.agent}@axbus.invalid`,
      },
    }, (error, out, err) => {
      if (error?.name === 'AbortError' && signal?.aborted) {
        const finish = () => {
          try { assertActive(signal); }
          catch (cancelled) { reject(cancelled); }
        };
        if (child.pid && child.exitCode === null && child.signalCode === null) child.once('exit', finish);
        else finish();
      } else if (error && typeof error.code !== 'number') reject(new Error(`Git ${args[0]} failed: ${error.message}`));
      else resolve({ code: typeof error?.code === 'number' ? error.code : 0, out, err });
    });
    child.stdin?.on('error', () => { /* Git's exit status reports an early exit. */ });
    child.stdin?.end(input);
    return promise;
  }

  private async git(args: string[], input?: string) {
    const result = await this.run(args, input);
    if (result.code !== 0) throw new Error(`Git ${args[0]} failed: ${failure(result)}`);
    return result.out;
  }

  private branchPath({ project, branch }: BranchScope) {
    return `projects/${identifier(project, 'project')}/${identifier(branch, 'branch')}`;
  }
  private localPrefix() { return `refs/remotes/origin/${this.namespace}/`; }
  private sync(policy: RefreshPolicy = 'fresh') {
    return this.cache.refresh(this.backend, policy, this.requests.getStore());
  }

  private async resolveRef(ref: string): Promise<string | null> {
    const result = await this.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (result.code === 1) return null;
    if (result.code !== 0) throw new Error(failure(result));
    return objectId(result.out.trim());
  }

  private tip(scope: BranchScope) {
    return this.resolveRef(`${this.localPrefix()}${this.branchPath(scope)}`);
  }

  private async requiredTip(scope: BranchScope) {
    const commit = await this.tip(scope);
    if (!commit) throw new AxbusError('NOT_FOUND', `Branch not found: ${scope.project}/${scope.branch}`,
      'Call list_projects and list_branches for valid names; use init to create a project or fork to create a branch.');
    return commit;
  }

  private async contains(base: string, head: string) {
    if (base === head) return true;
    const result = await this.run(['merge-base', '--is-ancestor', objectId(base), objectId(head)]);
    if (result.code > 1) throw new Error(failure(result));
    return result.code === 0;
  }

  private async hasCommit(commit: string) {
    const result = await this.run(['rev-parse', '--verify', '--quiet', `${objectId(commit)}^{commit}`]);
    if (result.code === 1) return false;
    if (result.code !== 0) throw new Error(failure(result));
    return result.out.trim() === commit;
  }

  async view(query: SnapshotQuery): Promise<SnapshotView> {
    const { at, fresh } = query;
    if (at) objectId(at);
    if (at && !fresh) {
      const tip = await this.tip(query);
      if (tip && (at === tip || (await this.hasCommit(at) && await this.contains(at, tip)))) {
        return { commit: at, sync: await this.cache.snapshotStatus() };
      }
    }
    const sync = await this.sync(fresh ? 'fresh' : 'cached');
    const tip = await this.tip(query);
    if (at && (!tip || !(await this.hasCommit(at)) || !(await this.contains(at, tip)))) {
      throw new AxbusError('STALE_SNAPSHOT', 'Requested snapshot is not on the observed branch',
        'Call list_branches with fresh: true. Read the intended project and branch using its returned tip, or omit at.');
    }
    return { commit: at ?? tip, sync };
  }

  async file(commit: string | null, path: string): Promise<StoredFile | undefined> {
    if (!commit) return;
    const entry = await this.git(['ls-tree', '-z', commit, '--', path]);
    if (!entry) return;
    const match = /^100644 blob ([0-9a-f]+)\t([^\0]+)\0$/.exec(entry);
    if (!match || match[2] !== path) throw new Error(`Not a regular axbus file: ${path}`);
    const revision = objectId(match[1]);
    return { revision, text: await this.git(['cat-file', 'blob', revision]) };
  }

  private async tree(parent: string | null, path: string, text: string) {
    await this.git(['read-tree', ...(parent ? [parent] : ['--empty'])]);
    const revision = objectId((await this.git(['hash-object', '-w', '--stdin'], text)).trim());
    await this.git(['update-index', '--add', '--cacheinfo', `100644,${revision},${path}`]);
    return { tree: objectId((await this.git(['write-tree'])).trim()), revision };
  }

  private async commit(tree: string, parents: string[], summary: string) {
    return objectId((await this.git(['commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-F', '-'], summary + '\n')).trim());
  }

  private async observePublication(scope: BranchScope, commit: string) {
    const sync = await this.sync();
    const tip = await this.tip(scope);
    const contains = Boolean(tip && (tip === commit || (await this.hasCommit(commit) && await this.contains(commit, tip))));
    return { tip, contains, sync };
  }

  async publicationStatus(scope: BranchScope, commit: string) {
    this.branchPath(scope);
    objectId(commit);
    const { tip, contains, sync } = await this.observePublication(scope, commit);
    return { ...scope, candidate_commit: commit, tip, status: contains ? 'published' : 'not_observed', sync,
      hint: contains ? 'This commit is in the observed remote history. Do not submit it again.'
        : 'The current remote history does not contain this commit. This does not prove an interrupted request can never complete.' };
  }

  private publish(scope: BranchScope, commit: string, previous: string | null) {
    const path = this.branchPath(scope);
    const destination = `refs/heads/${this.namespace}/${path}`;
    // Every non-initial candidate has previous as a parent. Require that exact tip, even for merges.
    const lease = `--force-with-lease=${destination}:${previous ?? ''}`;
    return publishCommit({ ...scope, commit, previous }, {
      push: async (): Promise<PushAttempt> => {
        const result = await this.run(['push', '--porcelain', lease, '--', this.remote, `${commit}:${destination}`]);
        if (result.code === 0) return { kind: 'accepted' };
        for (const line of result.out.split('\n')) {
          const [flag, refs, summary] = line.split('\t');
          if (flag === '!' && refs?.endsWith(`:${destination}`) && summary) {
            const moved = /^\[rejected\] \((?:stale info|fetch first|non-fast-forward)\)/.test(summary) ||
              /^\[remote rejected\] \((?:failed to update ref|incorrect old value provided)\)/.test(summary);
            return { kind: 'rejected', moved, diagnostic: `${summary.trim()}\n${failure(result)}` };
          }
        }
        return { kind: 'unknown', diagnostic: failure(result) };
      },
      observe: () => this.observePublication(scope, commit),
      // A received acknowledgement is final. Local bookkeeping may finish even if the caller cancels.
      updateCache: () => this.requests.run(undefined, () => this.cache.exclusive(async () => {
        if (await this.tip(scope) === previous) {
          await this.git(['update-ref', `${this.localPrefix()}${path}`, commit, previous ?? '0'.repeat(commit.length)]);
        }
      })),
    }, this.requests.getStore());
  }

  async write(change: FileChange): Promise<Publication> {
    const { project, branch, path, summary, revise } = change;
    const scope = { project, branch };
    await this.sync();
    for (let attempt = 0; attempt < 5; attempt++) {
      const tip = await this.requiredTip(scope);
      const current = await this.file(tip, path);
      const text = await revise(current, tip);
      if (current?.text === text) return { ...receipt(scope, tip), revision: current.revision };
      const { tree, revision } = await this.tree(tip, path, text);
      const commit = await this.commit(tree, [tip], summary);
      const decision = await this.publish(scope, commit, tip);
      if (decision.published) return { ...receipt(scope, commit, decision), revision };
    }
    throw new AxbusError('STALE_SNAPSHOT', 'Branch changed repeatedly; this write was not published',
      'Refresh the branch and retry with the original input after reviewing the new state.', { stage: 'publish' });
  }

  async initialize(project: string, legacyCommit?: string) {
    const scope = { project: identifier(project, 'project'), branch: 'main' };
    if (legacyCommit !== undefined && project !== DEFAULT_PROJECT) throw new Error(`Legacy migration is only allowed into ${DEFAULT_PROJECT}`);
    await this.sync();
    const existing = await this.tip(scope);
    const legacy = project === DEFAULT_PROJECT && (!existing || legacyCommit !== undefined)
      ? await this.resolveRef(`${this.localPrefix()}main`) : null;
    if (legacyCommit !== undefined) {
      if (legacy !== objectId(legacyCommit)) throw new AxbusError('STALE_SNAPSHOT', 'Legacy branch moved or does not exist', 'Verify the current refs/heads/axbus/main tip, then pass that SHA as legacy_commit.');
      if (existing && !(await this.contains(legacyCommit, existing))) throw new Error('Project already exists with different history');
      if (existing) return receipt(scope, existing);
      const decision = await this.publish(scope, legacyCommit, null);
      if (decision.published) return receipt(scope, legacyCommit, decision);
      const current = await this.requiredTip(scope);
      if (!(await this.contains(legacyCommit, current))) throw new Error('Project already exists with different history');
      return receipt(scope, current);
    }
    if (existing) return receipt(scope, existing);
    if (legacy) throw new AxbusError('MIGRATION_REQUIRED', 'Legacy axbus history found',
      `Review ${legacy} on refs/heads/${this.namespace}/main, then call init with project "axbus" and legacy_commit "${legacy}".`);
    await this.git(['read-tree', '--empty']);
    const tree = objectId((await this.git(['write-tree'])).trim());
    const commit = await this.commit(tree, [], `Initialize axbus project ${project}`);
    const decision = await this.publish(scope, commit, null);
    return decision.published ? receipt(scope, commit, decision) : receipt(scope, await this.requiredTip(scope));
  }

  async originalFile(commit: string, path: string) {
    const origin = (await this.git(['log', '-1', '--format=%H', '--diff-filter=A', objectId(commit), '--', path])).trim();
    if (origin) return this.file(objectId(origin), path);
  }

  async entries(commit: string, directory: string) {
    const records = await this.git(['ls-tree', '-r', '-z', commit, '--', directory]);
    return records.split('\0').flatMap((record) => {
      const match = /^100644 blob ([0-9a-f]+)\t(.+)$/s.exec(record);
      return match ? [{ path: match[2], revision: objectId(match[1]) }] : [];
    });
  }

  async arrivalOrder(commit: string, directory: string) {
    const paths = await this.git(['log', '--first-parent', '--full-history', '--diff-merges=first-parent',
      '--no-renames', '--diff-filter=A', '--name-only', '--format=', '-z', commit, '--', directory]);
    return paths.split('\0').map((path) => path.trimStart()).filter(Boolean);
  }

  private async projectRefs(project?: string) {
    const root = `${this.localPrefix()}projects/`;
    const prefix = project === undefined ? root : `${root}${identifier(project, 'project')}/`;
    const refs = await this.git(['for-each-ref', '--sort=refname', '--format=%(refname)%09%(objectname)', prefix]);
    return refs.trimEnd().split('\n').flatMap((line) => {
      const [ref, oid] = line.split('\t');
      if (!ref.startsWith(root)) return [];
      const [project, branch, nested] = ref.slice(root.length).split('/');
      return nested !== undefined || !name.test(project) || !name.test(branch ?? '') ? [] : [{ project, branch, tip: objectId(oid) }];
    });
  }

  async listProjects(fresh = false) {
    const sync = await this.sync(fresh ? 'fresh' : 'cached');
    const projects = (await this.projectRefs()).filter(({ branch }) => branch === 'main')
      .map(({ project }) => ({ project, default_branch: 'main' }));
    return { projects, sync };
  }

  async listBranches(project: string, fresh = false) {
    identifier(project, 'project');
    const sync = await this.sync(fresh ? 'fresh' : 'cached');
    const refs = await this.projectRefs(project);
    if (!refs.some(({ branch }) => branch === 'main')) throw new AxbusError('NOT_FOUND', `Project not found: ${project}`, 'Call list_projects or initialize it with init.');
    return { project, branches: refs.map(({ branch, tip }) => ({ branch, tip, is_default: branch === 'main' })), sync };
  }

  async listFiles(commit: string, directory: string, since?: string) {
    if (since && since !== commit && (!(await this.hasCommit(since)) || !(await this.contains(since, commit)))) {
      throw new AxbusError('STALE_SNAPSHOT', 'Cursor is not an ancestor of the observed snapshot', 'Read again with fresh: true; if the branch was rewritten or changed, omit since and cursor to resync.');
    }
    const paths = since
      ? await this.git(['diff', '--name-only', '--diff-filter=AM', '--no-renames', '-z', since, commit, '--', directory])
      : await this.git(['ls-tree', '-r', '--name-only', '-z', commit, '--', directory]);
    return paths.split('\0').filter(Boolean);
  }

  async fork(project: string, branch: string, source: string, sourceCommit: string) {
    const scope = { project, branch };
    await this.sync();
    if (await this.requiredTip({ project, branch: source }) !== objectId(sourceCommit)) {
      throw new AxbusError('STALE_SNAPSHOT', 'Source branch moved or source_commit belongs to a different project', 'Call list_branches with fresh: true in this project; pass the current source tip as source_commit.');
    }
    const current = await this.tip(scope);
    if (current === sourceCommit) return receipt(scope, sourceCommit);
    if (!current) {
      const decision = await this.publish(scope, sourceCommit, null);
      if (decision.published) return receipt(scope, sourceCommit, decision);
    }
    throw new AxbusError('CONFLICT', 'Branch already exists', 'Call list_branches and choose a new branch name or reuse the existing branch.');
  }

  async diff(project: string, base: string, head: string, mode: 'branch' | 'snapshot', paths: readonly string[], fresh = false) {
    const sync = await this.sync(fresh ? 'fresh' : 'cached');
    const baseTip = await this.requiredTip({ project, branch: base });
    const headCommit = await this.requiredTip({ project, branch: head });
    const baseCommit = mode === 'branch' ? (await this.git(['merge-base', baseTip, headCommit])).trim() : baseTip;
    const patch = await this.git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', baseCommit, headCommit, '--', ...paths]);
    return { project, base_tip: baseTip, base_commit: baseCommit, head_commit: headCommit, patch, sync };
  }

  async merge(project: string, target: string, source: string, targetCommit: string, sourceCommit: string) {
    const scope = { project, branch: target };
    await this.sync();
    if (await this.requiredTip(scope) !== objectId(targetCommit) || await this.requiredTip({ project, branch: source }) !== objectId(sourceCommit)) {
      throw new AxbusError('STALE_SNAPSHOT', 'A branch moved; review the diff again',
        'Call diff with fresh: true using base=target and head=source. Review the patch and pass base_tip and head_commit as the new commit arguments.');
    }
    if (await this.contains(sourceCommit, targetCommit)) return receipt(scope, targetCommit);
    const result = await this.run(['merge-tree', '--write-tree', targetCommit, sourceCommit]);
    if (result.code === 1) throw new AxbusError('CONFLICT', `Merge conflict; nothing was published:\n${result.out.slice(0, 4000)}`,
      'Compare both branches with diff, then reconcile the conflicting files before retrying. To share only a conclusion, use remember on the target branch.');
    if (result.code !== 0) throw new Error(`Git merge-tree failed: ${failure(result)}`);
    const commit = await this.commit(objectId(result.out.split('\n')[0].trim()), [targetCommit, sourceCommit], `merge: ${source} into ${target}`);
    const decision = await this.publish(scope, commit, targetCommit);
    if (!decision.published) throw new AxbusError('STALE_SNAPSHOT', 'Target branch moved; review the diff again',
      'Call diff with fresh: true and retry only after reviewing the new tip SHAs.');
    return receipt(scope, commit, decision);
  }
}
