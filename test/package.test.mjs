import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
const fixture = JSON.parse(await readFile(new URL('fixtures/npm-package.json', import.meta.url), 'utf8'));

test('npm tarball exchanges MCP messages through npm exec and bunx', { timeout: 90_000 }, async () => {
  assert.ok(npm, 'Run this test with npm run test:package');
  const temp = await mkdtemp(join(tmpdir(), 'axbus-package-'));
  const consumer = join(temp, 'consumer');
  const remote = join(temp, 'remote.git');
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
  delete env.AXBUS_REMOTE;
  const settings = { ...env, AXBUS_AGENT: fixture.agent, AXBUS_PROJECT: fixture.project,
    AXBUS_CACHE_DIR: join(temp, 'cache'), AXBUS_NAMESPACE: 'axbus' };
  const cli = ['exec', '--offline', '--', 'axbus'];
  const client = new Client({ name: 'tarball-smoke', version: '1.0.0' });
  const bunClient = new Client({ name: 'bunx-tarball-smoke', version: '1.0.0' });
  try {
    const [pack] = JSON.parse(execFileSync(process.execPath, [npm, 'pack', '--json', '--no-foreground-scripts', '--pack-destination', temp],
      { cwd: root, encoding: 'utf8', timeout: 20_000 }));
    assert.deepEqual(pack.files.map(({ path }) => path).filter((path) => !/^licen[cs]e(?:\.|$)/i.test(path)).sort(),
      ['README.md', 'dist/axbus.js', 'package.json']);
    await mkdir(consumer);
    await writeFile(join(consumer, 'package.json'), '{"private":true}');
    execFileSync(process.execPath, [npm, 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', join(temp, pack.filename)],
      { cwd: consumer, stdio: 'pipe', timeout: 50_000 });
    const installed = join(consumer, 'node_modules', pack.name);
    const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
    assert.notEqual(manifest.private, true);
    assert.equal(manifest.publishConfig.access, 'public');
    assert.match(await readFile(join(installed, manifest.bin.axbus), 'utf8'), /^#!\/usr\/bin\/env node\n/);
    const noRemote = spawnSync(process.execPath, [npm, ...cli], { cwd: consumer, env: settings, input: '', encoding: 'utf8', timeout: 5000 });
    assert.ifError(noRemote.error);
    assert.equal(noRemote.status, 1);
    assert.equal(noRemote.stdout, '');
    assert.match(noRemote.stderr, /AXBUS_REMOTE is required/);

    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [npm, ...cli], cwd: consumer,
      env: { ...settings, AXBUS_REMOTE: remote }, stderr: 'inherit' }));
    async function call(name, args) {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15_000 });
      assert.equal(result.structuredContent?.ok, true, JSON.stringify(result));
      return result.structuredContent;
    }
    await call('init', {});
    const id = randomUUID();
    const { channel, body, project, agent } = fixture;
    assert.equal((await call('send', { channel, id, body })).outcome, 'published');
    const result = await call('read', { channel, fresh: true });
    assert.equal(result.project, project);
    assert.deepEqual(result.messages.map((message) => [message.id, message.sender, message.body]), [[id, agent, body]]);

    await bunClient.connect(new StdioClientTransport({
      command: 'bun',
      args: ['x', '--bun', '--package', join(temp, pack.filename), 'axbus'],
      cwd: consumer, env: { ...settings, AXBUS_REMOTE: remote }, stderr: 'inherit',
    }));
    const replyId = randomUUID();
    const sent = await bunClient.callTool({ name: 'send', arguments: { channel, id: replyId, reply_to: id, body } },
      undefined, { timeout: 15_000 });
    assert.equal(sent.structuredContent?.outcome, 'published', JSON.stringify(sent));
    const updated = await call('read', { channel, since: result.commit, fresh: true });
    assert.deepEqual(updated.messages.map((message) => [message.id, message.reply_to]), [[replyId, id]]);
  } finally {
    await Promise.all([client.close(), bunClient.close()]);
    await rm(temp, { recursive: true, force: true });
  }
});
