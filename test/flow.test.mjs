import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const fixture = JSON.parse(await readFile(new URL('fixtures/team-flow.json', import.meta.url), 'utf8'));
const entry = fileURLToPath(new URL('../dist/axbus.js', import.meta.url));
const live = Boolean(process.env.AXBUS_LIVE);
const remoteUrl = process.env.AXBUS_REMOTE;
if (live && !remoteUrl?.trim()) throw new Error('Set AXBUS_REMOTE to a writable test repository when AXBUS_LIVE is enabled.');

async function connect(t, remote, namespace, agent, env = {}) {
  const client = new Client({ name: `test-${agent}`, version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)),
      AXBUS_REMOTE: remote, AXBUS_NAMESPACE: namespace, AXBUS_AGENT: agent,
      ...env,
    },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => { stderr += chunk; });
  t.after(() => client.close());
  try { await client.connect(transport); }
  catch (error) { throw new Error(`${error.message}\n${stderr}`, { cause: error }); }
  return {
    list: () => client.listTools(),
    async call(name, args, expectedError) {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
      assert.equal(Boolean(result.isError), Boolean(expectedError), `${name}: ${JSON.stringify(result)}`);
      if (expectedError) {
        assert.match(result.content[0].text, expectedError);
        assert.equal(result.structuredContent.ok, false);
        assert.ok(result.structuredContent.error.code);
        assert.ok(result.structuredContent.error.hint);
        return result.structuredContent.error;
      }
      assert.equal(result.structuredContent.ok, true);
      return result.structuredContent;
    },
  };
}

async function countFetches(traces) {
  const counts = await Promise.all(traces.map(async (trace) => {
    const content = await readFile(trace, 'utf8');
    return content.trim().split('\n').filter((line) => {
      const event = JSON.parse(line);
      return event.event === 'start' && event.argv.includes('fetch');
    }).length;
  }));
  return counts.reduce((sum, count) => sum + count, 0);
}

test('two MCP agents exchange, revise, fork, diff, share selective changes and merge', { timeout: live ? 240_000 : 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'axbus-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote = live ? remoteUrl : dir;
  if (!live) execFileSync('git', ['init', '--bare', dir], { stdio: 'ignore' });
  const namespace = live ? `axbus-smoke-${randomUUID()}` : 'axbus';
  const env = { AXBUS_CACHE_DIR: join(dir, 'cache') };
  if (live) t.diagnostic(`Isolated GitLab refs: refs/heads/${namespace}/*`);
  const author = await connect(t, remote, namespace, 'author', env);
  const reviewer = await connect(t, remote, namespace, 'reviewer', env);
  const { channel } = fixture;
  assert.ok((await author.list()).tools.some(({ name }) => name === 'merge'));
  const empty = await Promise.all([author.call('list_projects', {}), reviewer.call('list_projects', {})]);
  for (const result of empty) assert.deepEqual(result.projects, []);
  assert.deepEqual(empty.map(({ sync }) => sync.source).sort(), ['cache', 'remote']);
  if (live) t.diagnostic('Concurrent GitLab reads: one remote refresh, one shared-cache result');
  await author.call('init', {});
  const questionId = randomUUID();
  const question = await author.call('send', { channel, id: questionId, body: fixture.question });
  assert.equal((await reviewer.call('publication_status', { commit: question.commit })).status, 'published');
  const replay = await author.call('send', { channel, id: questionId, body: fixture.question });
  assert.equal(replay.commit, question.commit);
  await reviewer.call('send', { channel, id: questionId, body: 'Conflicting ID' }, /message ID already used/i);
  const seen = await reviewer.call('read', { channel });
  assert.equal(seen.messages[0].body, fixture.question);
  const [reply] = await Promise.all([
    reviewer.call('send', { channel, id: randomUUID(), body: fixture.reply, reply_to: questionId }),
    author.call('send', { channel, id: randomUUID(), body: '추가 근거 확인 중' }),
  ]);
  const page = await author.call('read', { channel, since: seen.commit, limit: 1 });
  assert.equal(page.messages.length, 1);
  assert.ok(page.next_cursor);
  const tail = await reviewer.call('read', { channel, cursor: page.next_cursor, limit: 1 });
  assert.equal(tail.next_cursor, null);
  assert.equal(new Set([...page.messages, ...tail.messages].map(({ id }) => id)).size, 2);
  assert.equal([...page.messages, ...tail.messages].find(({ id }) => id === reply.id).reply_to, questionId);
  const base = await author.call('remember', { path: fixture.memory, body: fixture.baseMemory, expected_revision: null });
  const experiment = await author.call('fork', { branch: 'experiment', source: 'main', source_commit: base.commit });
  assert.equal(experiment.commit, base.commit);
  await reviewer.call('edit_message', { branch: 'experiment', channel, id: reply.id, expected_revision: reply.revision, body: fixture.editedReply });
  await reviewer.call('remember', { branch: 'experiment', path: fixture.memory, body: fixture.experimentMemory, expected_revision: base.revision, source_message: reply.id });
  await reviewer.call('put_data', { branch: 'experiment', path: fixture.data, body: fixture.experimentData, expected_revision: null });
  const delta = await author.call('diff', { base: 'main', head: 'experiment' });
  assert.equal(delta.base_commit, base.commit);
  assert.match(delta.patch, /\+.*해당 테넌트/);
  assert.match(delta.patch, /scope\.json/);
  assert.match(delta.patch, new RegExp(reply.id));
  const before = await author.call('read', { channel });
  assert.equal(before.messages.find(({ id }) => id === reply.id).body, fixture.reply);
  const note = await author.call('recall', { path: fixture.memory, branch: 'experiment', at: delta.head_commit });
  assert.equal(note.source_message, reply.id);
  assert.equal((await author.call('get_data', { path: fixture.data, branch: 'experiment', at: delta.head_commit })).body, fixture.experimentData);
  await author.call('fork', { source: 'main', branch: 'selection', source_commit: base.commit });
  await author.call('remember', { branch: 'selection', path: fixture.memory, body: note.body, expected_revision: base.revision, source_message: note.source_message, source_commit: note.commit });
  assert.equal((await reviewer.call('recall', { branch: 'selection', path: fixture.memory })).source_commit, delta.head_commit);
  assert.equal((await reviewer.call('read', { branch: 'selection', channel, since: before.commit })).messages.length, 0);
  await author.call('get_data', { branch: 'selection', path: fixture.data }, /not found/i);
  const moved = await author.call('remember', { path: 'cache/approval.md', body: 'Reviewed experiment', expected_revision: null });
  await author.call('merge', { target: 'main', source: 'experiment', target_commit: delta.base_tip, source_commit: delta.head_commit }, /branch moved/i);
  await reviewer.call('remember', { branch: 'selection', path: fixture.memory, body: fixture.alternativeMemory, expected_revision: base.revision }, /revision conflict/i);
  await author.call('edit_message', { branch: 'experiment', channel, id: reply.id, expected_revision: reply.revision, body: 'not mine' }, /only the message author/i);
  await reviewer.call('send', { branch: 'experiment', channel, id: reply.id, body: fixture.reply, reply_to: questionId });
  const merged = await author.call('merge', { target: 'main', source: 'experiment', target_commit: moved.commit, source_commit: delta.head_commit });
  assert.equal((await reviewer.call('read', { channel, since: before.commit })).messages.find(({ id }) => id === reply.id).body, fixture.editedReply);
  assert.equal((await reviewer.call('read', { channel, at: merged.commit })).messages.find(({ id }) => id === reply.id).body, fixture.editedReply);
  assert.equal((await reviewer.call('get_data', { path: fixture.data })).body, fixture.experimentData);
  await author.call('put_data', { path: '../escape', body: 'no', expected_revision: null }, /invalid/i);
  const conflict = await author.call('fork', { source: 'main', branch: 'conflict', source_commit: merged.commit });
  const current = await author.call('recall', { path: fixture.memory });
  const ours = await author.call('remember', { path: fixture.memory, body: 'ours\n', expected_revision: current.revision });
  const theirs = await reviewer.call('remember', { branch: conflict.branch, path: fixture.memory, body: 'theirs\n', expected_revision: current.revision });
  await author.call('merge', { target: 'main', source: 'conflict', target_commit: ours.commit, source_commit: theirs.commit }, /merge conflict/i);
  assert.equal((await reviewer.call('recall', { path: fixture.memory })).body, 'ours\n');
});

test('MCP processes coalesce fetches, use pinned snapshots offline, and reject stale merges', { skip: live, timeout: 45_000 }, async (t) => {
  const sample = JSON.parse(await readFile(new URL('fixtures/fetch-cache.json', import.meta.url), 'utf8'));
  const dir = await mkdtemp(join(tmpdir(), 'axbus-cache-test-'));
  const remote = join(dir, 'remote.git');
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  const traces = ['reader-one', 'reader-two'].map((name) => join(dir, `${name}.trace`));
  const env = { AXBUS_CACHE_DIR: join(dir, 'shared'), AXBUS_CACHE_TTL_MS: '300000' };
  const [one, two] = await Promise.all(traces.map((trace, i) => connect(t, remote, 'axbus', `reader-${i}`, {
    ...env, GIT_TRACE2_EVENT: trace,
  })));
  const writer = await connect(t, remote, 'axbus', 'writer', { AXBUS_CACHE_DIR: join(dir, 'isolated') });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fetches = () => countFetches(traces);

  const channel = sample.channel;
  const id = randomUUID();
  await writer.call('init', {});
  await writer.call('send', { channel, id, body: sample.initial });
  await writer.call('remember', { path: sample.memoryPath, body: sample.memory, expected_revision: null });
  const base = await writer.call('put_data', { path: sample.dataPath, body: sample.data, expected_revision: null });
  await writer.call('fork', { branch: 'experiment', source_commit: base.commit });
  const experiment = await writer.call('send', { branch: 'experiment', channel, id: randomUUID(), body: 'experiment' });
  const [a, b] = await Promise.all([one.call('read', { channel }), two.call('read', { channel })]);
  assert.equal(a.commit, base.commit);
  assert.equal(b.commit, base.commit);
  assert.equal(a.messages[0].body, sample.initial);
  assert.equal(await fetches(), 1);
  assert.equal((await one.call('recall', { path: sample.memoryPath, at: a.commit })).body, sample.memory);
  assert.equal((await two.call('get_data', { path: sample.dataPath, at: b.commit })).body, sample.data);
  assert.equal((await one.call('diff', { head: 'experiment' })).head_commit, experiment.commit);
  assert.equal(await fetches(), 1);

  const advanced = await writer.call('send', { channel, id: randomUUID(), body: sample.remoteOnly });
  assert.equal((await two.call('read', { channel })).commit, base.commit);
  assert.equal(await fetches(), 1);
  await one.call('merge', { source: 'experiment', target_commit: base.commit, source_commit: experiment.commit }, /branch moved/i);
  assert.equal(await fetches(), 2);
  assert.equal((await two.call('read', { channel })).commit, advanced.commit);
  const fresh = await two.call('read', { channel, fresh: true });
  assert.equal(fresh.commit, advanced.commit);
  assert.equal(fresh.sync.source, 'remote');
  assert.equal(await fetches(), 3);

  await rename(remote, join(dir, 'offline.git'));
  const pinned = await two.call('read', { channel, at: b.commit });
  assert.equal(pinned.sync.source, 'snapshot');
  assert.equal(pinned.commit, base.commit);
  assert.equal(await fetches(), 3);
  await one.call('read', { channel, fresh: true }, /fetch failed/i);
  const stale = await two.call('read', { channel });
  assert.equal(stale.commit, advanced.commit);
  assert.ok(stale.sync.stale);
  assert.ok(stale.sync.fetched_at);
  assert.ok(stale.sync.retry_at);
  const deferred = await two.call('read', { channel, fresh: true }, /backoff/i);
  assert.equal(deferred.retry_at, stale.sync.retry_at);
  assert.equal(deferred.next, 'wait');
  assert.equal(deferred.outcome, 'none');
  await one.call('send', { channel, id: randomUUID(), body: sample.duringOutage }, /backoff/i);
  assert.equal(await fetches(), 4);
});

test('discover projects and snapshots, order recent messages, and isolate project history', { timeout: live ? 240_000 : 60_000 }, async (t) => {
  const sample = JSON.parse(await readFile(new URL('fixtures/project-discovery.json', import.meta.url), 'utf8'));
  const [checkout, infra] = sample.projects;
  const dir = await mkdtemp(join(tmpdir(), 'axbus-project-test-'));
  const remote = live ? remoteUrl : join(dir, 'remote.git');
  if (!live) execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  const namespace = live ? `axbus-smoke-${randomUUID()}` : 'axbus';
  if (live) t.diagnostic(`Project discovery refs: refs/heads/${namespace}/projects/*`);
  const env = { AXBUS_CACHE_DIR: join(dir, 'cache'), AXBUS_PROJECT: checkout };
  const writer = await connect(t, remote, namespace, 'writer', env);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const channel = sample.channel;
  const invalid = await writer.call('read', { channel, chanell: channel, limit: '10', fresh: 'true' }, /invalid_arguments/i);
  assert.deepEqual(invalid.issues.map(({ field }) => field).sort(), ['chanell', 'fresh', 'limit']);
  assert.match(invalid.issues.find(({ field }) => field === 'chanell').hint, /channel/);
  const invalidIds = await writer.call('send', { project: '../infra', channel, id: '123', body: '  ' }, /invalid_arguments/i);
  assert.deepEqual(invalidIds.issues.map(({ field }) => field).sort(), ['body', 'id', 'project']);
  const missing = await writer.call('send', { channel, id: sample.olderId, body: sample.olderBody }, /not found|initialize/i);
  assert.equal(missing.code, 'NOT_FOUND');
  assert.match(missing.hint, /init/);
  assert.equal((await writer.list()).tools.find(({ name }) => name === 'read').inputSchema.additionalProperties, false);
  await writer.call('init', {});
  await writer.call('init', { project: infra });
  const older = await writer.call('send', { channel, id: sample.olderId, body: sample.olderBody });
  await writer.call('send', { channel, id: sample.newerId, body: sample.newerBody });
  await writer.call('edit_message', { channel, id: older.id, expected_revision: older.revision, body: sample.editedBody });
  await writer.call('read', { project: checkout, channel, cursor: 'e30' }, /invalid_cursor/i);
  for (const path of sample.memory) await writer.call('remember', { path, body: sample.note, expected_revision: null });
  const tip = await writer.call('put_data', { path: sample.data, body: sample.dataBody, expected_revision: null });
  await writer.call('fork', { branch: 'trial', source_commit: tip.commit });
  const trial = await writer.call('send', { branch: 'trial', channel, id: randomUUID(), body: 'Trial-only post' });

  const reader = await connect(t, remote, namespace, 'reader', { ...env, AXBUS_PROJECT: 'axbus' });
  const projects = await reader.call('list_projects', {});
  assert.deepEqual(projects.projects.map(({ project }) => project), sample.projects);
  const project = projects.projects[0].project;
  const branches = await reader.call('list_branches', { project });
  assert.deepEqual(branches.branches.map(({ branch }) => branch), ['main', 'trial']);
  const at = branches.branches.find(({ is_default }) => is_default).tip;
  const channels = await reader.call('list_channels', { project, at });
  assert.deepEqual(channels.channels, [{ channel }]);
  assert.equal(channels.sync.source, 'snapshot');
  const discovered = channels.channels[0].channel;
  const first = await reader.call('read', { project, channel: discovered, at, limit: 1 });
  assert.equal(first.messages[0].id, sample.newerId);
  const notes = await reader.call('list_memory', { project, at, prefix: 'cache', limit: 1 });
  assert.equal(notes.notes[0].path, sample.memory[0]);
  const retrieved = await reader.call('recall', { project, at, path: notes.notes[0].path });
  assert.equal(retrieved.body, sample.note);
  const artifacts = await reader.call('list_data', { project, at });
  assert.deepEqual(artifacts.entries.map(({ path }) => path), [sample.data]);
  assert.equal((await reader.call('get_data', { project, at, path: artifacts.entries[0].path })).body, sample.dataBody);
  const sent = await reader.call('send', { project, channel: discovered, id: randomUUID(), body: sample.reply, reply_to: first.messages[0].id });
  const next = await reader.call('read', { project, channel: discovered, cursor: first.next_cursor });
  assert.equal(next.commit, at);
  assert.deepEqual(next.messages.map(({ body }) => body), [sample.editedBody]);
  assert.equal(next.next_cursor, null);
  assert.equal((await reader.call('read', { project, channel: discovered, limit: 1 })).messages[0].id, sent.id);
  await reader.call('merge', { project, source: 'trial', target_commit: sent.commit, source_commit: trial.commit });
  assert.equal((await reader.call('read', { project, channel: discovered, limit: 1 })).messages[0].id, trial.id);
  const otherNotes = await reader.call('list_memory', { project, prefix: 'cache', cursor: notes.next_cursor });
  assert.deepEqual(otherNotes.notes.map(({ path }) => path), [sample.memory[1]]);
  await reader.call('list_memory', { project: infra, prefix: 'cache', cursor: notes.next_cursor }, /cursor.*scope/i);
  await reader.call('read', { project: infra, channel, cursor: first.next_cursor }, /cursor.*scope/i);
  await reader.call('read', { project: infra, channel, at }, /snapshot.*branch/i);
  await reader.call('fork', { project: infra, branch: 'foreign', source_commit: tip.commit }, /branch moved/i);
  assert.deepEqual((await reader.call('list_channels', { project: infra })).channels, []);
  assert.deepEqual((await reader.call('list_memory', { project: infra })).notes, []);

  if (!live) {
    execFileSync('git', ['--git-dir', remote, 'update-ref', 'refs/heads/axbus/main', sent.commit]);
    await reader.call('init', {}, /legacy_commit/i);
    await reader.call('init', { legacy_commit: tip.commit }, /legacy.*moved/i);
    const migrated = await reader.call('init', { legacy_commit: sent.commit });
    assert.equal(migrated.commit, sent.commit);
    assert.equal((await reader.call('read', { channel })).messages[0].id, sent.id);
    assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/axbus/main'], { encoding: 'utf8' }).trim(), sent.commit);
  }
});
