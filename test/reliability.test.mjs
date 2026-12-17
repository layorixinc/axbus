import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const entry = fileURLToPath(new URL('../dist/axbus.js', import.meta.url));
const hook = fileURLToPath(new URL('fixtures/receive-fault.mjs', import.meta.url));

async function waitForReceipt(path) {
  const deadline = Date.now() + 8000;
  for (;;) {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) {
      if ((error.code !== 'ENOENT' && !(error instanceof SyntaxError)) || Date.now() >= deadline) throw error;
      await delay(40);
    }
  }
}

test('MCP reports repair hints, confirmed publication warnings, and cancelled Git effects', { skip: Boolean(process.env.AXBUS_LIVE), timeout: 45_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'axbus-faults-'));
  const remote = join(dir, 'remote.git');
  const cache = join(dir, 'cache');
  const fault = join(dir, 'fault.json');
  const release = join(dir, 'release');
  const client = new Client({ name: 'axbus-reliability', version: '1.0.0' });
  let clientClosed = false;
  try {
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)),
      AXBUS_REMOTE: remote, AXBUS_CACHE_DIR: cache, AXBUS_NAMESPACE: 'axbus', AXBUS_PROJECT: 'axbus', AXBUS_AGENT: 'tester',
      AXBUS_TEST_NODE: process.execPath.replaceAll('\\', '/'), AXBUS_TEST_HOOK: hook.replaceAll('\\', '/'), AXBUS_TEST_FAULT: fault,
    } }));
    const call = (name, args, signal) => client.callTool({ name, arguments: args }, undefined, { timeout: 15_000, signal });
    const channel = 'ops';
    const bad = await call('read', { chanell: channel, limit: '3' });
    assert.equal(bad.isError, true);
    assert.deepEqual(bad.structuredContent.error.parameters.required, ['channel']);
    assert.ok(bad.structuredContent.error.parameters.optional.includes('limit'));
    assert.equal(bad.structuredContent.error.issues.find((issue) => issue.field === 'chanell').suggestion, 'channel');
    assert.equal(bad.structuredContent.error.next, 'fix_input');
    assert.equal(bad.structuredContent.error.outcome, 'none');
    const root = (await call('init', {})).structuredContent.commit;
    const cachedRepo = join(cache, (await readdir(cache)).find((name) => /^[a-f0-9]{64}$/.test(name)));
    const fetchLock = `${cachedRepo}.lock`;
    await mkdir(fetchLock);
    const before = new AbortController();
    const id = randomUUID();
    const cancelled = call('send', { channel, id, body: 'do not post' }, before.signal);
    const rejection = assert.rejects(cancelled);
    await delay(100);
    before.abort();
    await rejection;
    // The single MCP execution queue must be free while the held fetch lock remains.
    assert.equal((await call('read', { channel, at: root }, AbortSignal.timeout(3000))).structuredContent.commit, root);
    await rm(fetchLock, { recursive: true });
    const unaffected = await call('read', { channel, fresh: true });
    assert.equal(unaffected.structuredContent.commit, root);
    assert.deepEqual(unaffected.structuredContent.messages, []);

    const localRefLock = join(cachedRepo, 'refs', 'remotes', 'origin', 'axbus', 'projects', 'axbus', 'main.lock');
    await writeFile(join(remote, 'hooks', 'post-receive'), '#!/bin/sh\nexec "$AXBUS_TEST_NODE" "$AXBUS_TEST_HOOK"\n', { mode: 0o755 });
    await writeFile(fault, JSON.stringify({ lock: localRefLock }));
    const message = { channel, id: randomUUID(), body: 'published with a cache warning' };
    const sent = await call('send', message);
    assert.equal(sent.isError, undefined, JSON.stringify(sent));
    assert.equal(sent.structuredContent.outcome, 'published');
    assert.equal(sent.structuredContent.warnings[0].code, 'CACHE_UPDATE_FAILED');
    await rm(localRefLock);
    const remoteStatus = await call('publication_status', { commit: sent.structuredContent.commit });
    assert.equal(remoteStatus.structuredContent.status, 'published');
    assert.equal((await call('publication_status', { commit: '3'.repeat(40) })).structuredContent.status, 'not_observed');
    assert.equal((await call('send', message)).structuredContent.unchanged, true);

    const receipt = join(dir, 'receipt');
    await writeFile(fault, JSON.stringify({ receipt, release }));
    const after = new AbortController();
    const running = call('send', { channel, id: randomUUID(), body: 'accepted before acknowledgement' }, after.signal);
    const aborted = assert.rejects(running);
    const received = await waitForReceipt(receipt);
    assert.equal(received.ref, 'refs/heads/axbus/projects/axbus/main');
    after.abort();
    await aborted;
    await writeFile(release, 'go');
    const recovered = await call('publication_status', { commit: received.commit });
    assert.equal(recovered.structuredContent.status, 'published');
    await client.close();
    clientClosed = true;
  } finally {
    await writeFile(release, 'go');
    if (!clientClosed) await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
