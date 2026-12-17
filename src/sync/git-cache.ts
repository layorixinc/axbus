import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { assertActive, AxbusError } from '../errors.js';
import type { CacheBackend, RefreshPolicy, SyncStatus } from './contracts.js';

interface FetchState {
  generation: number;
  fetchedAt: number | null;
  failures: number;
  retryAt: number;
}

const empty: FetchState = { generation: 0, fetchedAt: null, failures: 0, retryAt: 0 };

function status(source: SyncStatus['source'], state: FetchState, stale = false): SyncStatus {
  return {
    source, stale,
    fetched_at: state.fetchedAt === null ? null : new Date(state.fetchedAt).toISOString(),
    ...(stale && state.retryAt ? { retry_at: new Date(state.retryAt).toISOString() } : {}),
  };
}

export class GitCache {
  private constructor(readonly directory: string, private readonly ttl: number) {}

  static async open(remote: string, namespace: string) {
    const ttl = Number(process.env.AXBUS_CACHE_TTL_MS ?? 15_000);
    if (!Number.isInteger(ttl) || ttl < 0 || ttl > 300_000) throw new Error('Invalid AXBUS_CACHE_TTL_MS (0–300000)');
    const root = resolve(process.env.AXBUS_CACHE_DIR ?? join(homedir(), '.axbus', 'cache'));
    // Different SSH overrides/agents may imply different access even to the same URL.
    const scope = [remote, namespace, process.env.GIT_SSH, process.env.GIT_SSH_COMMAND, process.env.SSH_AUTH_SOCK];
    const directory = join(root, createHash('sha256').update(JSON.stringify(scope)).digest('hex'));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return new GitCache(directory, ttl);
  }

  async exclusive<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const deadline = Date.now() + 50_000;
    for (;;) {
      assertActive(signal, 'fetch');
      let release: () => Promise<void>;
      try { release = await lockfile.lock(this.directory, { stale: 45_000, update: 5_000 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
        if (Date.now() >= deadline) throw new AxbusError('REMOTE_UNAVAILABLE', 'Another process still holds the Git cache lock',
          'Wait for the current refresh to complete and retry. Do not delete the lock while another process is running.');
        try { await delay(100 + Math.floor(Math.random() * 150), undefined, { signal }); }
        catch (error) { assertActive(signal, 'fetch'); throw error; }
        continue;
      }
      try {
        assertActive(signal, 'fetch');
        return await operation();
      } finally { await release(); }
    }
  }

  async initialize(backend: CacheBackend) {
    // Check only under the same lock used for ref updates so first callers see a complete repository.
    await this.exclusive(async () => {
      try { await access(join(this.directory, 'config')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await backend.initialize();
      }
    });
  }

  private async state(): Promise<FetchState> {
    try { return JSON.parse(await readFile(join(this.directory, 'axbus-fetch.json'), 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
      throw error;
    }
  }

  private async save(state: FetchState) {
    const path = join(this.directory, 'axbus-fetch.json');
    await writeFile(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }

  async snapshotStatus() { return status('snapshot', await this.state()); }

  async refresh(backend: CacheBackend, policy: RefreshPolicy, signal?: AbortSignal): Promise<SyncStatus> {
    assertActive(signal, 'fetch');
    const before = await this.state();
    const cached = (state: FetchState): SyncStatus | undefined => {
      const now = Date.now();
      if (state.retryAt > now) {
        if (policy === 'cached' && state.fetchedAt !== null) return status('cache', state, true);
        const retry_at = new Date(state.retryAt).toISOString();
        throw new AxbusError('REMOTE_UNAVAILABLE', `Remote fetch backoff until ${retry_at}`,
          'Wait until retry_at before forcing a fetch. An ordinary read can use a previously cached snapshot.', { retry_at });
      }
      if (state.fetchedAt !== null && state.failures === 0 &&
          (state.generation !== before.generation || (policy === 'cached' && now - state.fetchedAt < this.ttl))) {
        return status('cache', state);
      }
    };
    return cached(before) ?? this.exclusive(async () => {
      const current = await this.state();
      const shared = cached(current);
      if (shared) return shared;
      try { await backend.fetch(); }
      catch (error) {
        assertActive(signal, 'fetch');
        const failures = current.failures + 1;
        const delay = Math.min(300_000, 10_000 * 2 ** Math.min(failures - 1, 5) * (1 + Math.random() * 0.25));
        const state = { ...current, failures, retryAt: Date.now() + Math.floor(delay) };
        await this.save(state);
        if (policy === 'cached' && current.fetchedAt !== null) return status('cache', state, true);
        const retry_at = new Date(state.retryAt).toISOString();
        throw new AxbusError('REMOTE_UNAVAILABLE', `Remote fetch failed; retry after ${retry_at}: ${error instanceof Error ? error.message : String(error)}`,
          'Check Git remote connectivity and credentials. Retry after retry_at.', { retry_at });
      }
      const state = { generation: current.generation + 1, fetchedAt: Date.now(), failures: 0, retryAt: 0 };
      await this.save(state);
      return status('remote', state);
    }, signal);
  }
}
