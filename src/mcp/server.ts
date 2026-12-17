#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_PROJECT } from '../git/contracts.js';
import { GitRepository } from '../git/repository.js';
import { Documents } from '../domain/documents.js';
import { Messages } from '../domain/messages.js';
import { toolSchemas } from './schemas.js';
import { ToolServer } from './tools.js';

const remote = process.env.AXBUS_REMOTE;
if (!remote?.trim()) {
  process.stderr.write('AXBUS_REMOTE is required. Set it in the MCP server environment to your Git repository URL.\n');
  process.exit(1);
}

const schemas = toolSchemas(process.env.AXBUS_PROJECT ?? DEFAULT_PROJECT);
const agent = process.env.AXBUS_AGENT ?? '';
const repository = await GitRepository.open(remote,
  process.env.AXBUS_NAMESPACE ?? 'axbus', agent);
const messages = new Messages(repository, agent);
const documents = new Documents(repository);
const tools = new ToolServer((signal, operation) => repository.withinRequest(signal, operation));

tools.register('init', 'Initialize a project explicitly. Set legacy_commit only to migrate the reviewed axbus/main history into axbus.',
  schemas.init, ({ project, legacy_commit }) => repository.initialize(project, legacy_commit));
tools.register('list_projects', 'Discover initialized projects and their default branches.',
  schemas.list_projects, ({ fresh }) => repository.listProjects(fresh));
tools.register('list_branches', 'List branch names and their observed tip SHAs within a project.',
  schemas.list_branches, ({ project, fresh }) => repository.listBranches(project, fresh));
tools.register('publication_status', 'Check whether a candidate commit is in the latest remote branch history. not_observed does not prove an interrupted write cannot land.',
  schemas.publication_status, ({ project, branch, commit }) => repository.publicationStatus({ project, branch }, commit));
tools.register('list_channels', 'List topic channels with messages on this project branch. Use at to pin a previously observed commit.',
  schemas.list_channels, (input) => messages.listChannels(input));
tools.register('list_memory', 'Find note paths and revisions. Use recall for content. Pass next_cursor as cursor with the same scope to continue.',
  schemas.list_memory, (input) => documents.list('memory', input));
tools.register('list_data', 'Find data paths and revisions. Use get_data for content. Pass next_cursor as cursor with the same scope to continue.',
  schemas.list_data, (input) => documents.list('data', input));
tools.register('send', 'Send free text. Generate a lowercase UUID as id and reuse that ID and exact body for retries. Use read to find reply_to.',
  schemas.send, (input) => messages.send(input));
tools.register('edit_message', 'Edit your own message. Use read to get its current revision for expected_revision.',
  schemas.edit_message, (input) => messages.edit(input));
tools.register('read', 'Read newest posts first. Set since to the last fully read commit for incremental changes; continue with next_cursor as cursor, keeping project, branch and channel.',
  schemas.read, (input) => messages.read(input));
tools.register('remember', 'Save a team note. For updates, use recall to get expected_revision; for a new path set it to null.',
  schemas.remember, (input) => documents.put('memory', input));
tools.register('recall', 'Read a versioned memory note. Use list_memory to discover its path.',
  schemas.recall, (input) => documents.get('memory', input));
tools.register('put_data', 'Store a small text artifact. For updates, use get_data to get expected_revision; for a new path set it to null.',
  schemas.put_data, (input) => documents.put('data', input));
tools.register('get_data', 'Read a small text artifact. Use list_data to discover its path.',
  schemas.get_data, (input) => documents.get('data', input));
tools.register('fork', 'Create a new branch inside one project. Use list_branches with fresh: true to obtain source_commit.',
  schemas.fork, ({ project, branch, source, source_commit }) => repository.fork(project, branch, source, source_commit));
tools.register('diff', 'Compare two branches of one project. Use list_branches to discover branch names.',
  schemas.diff, ({ project, base, head, mode, fresh }) => repository.diff(project, base, head, mode, ['messages/', 'memory/', 'data/'], fresh));
tools.register('merge', 'Merge reviewed tips in one project. Call diff, review its patch, then pass base_tip as target_commit and head_commit as source_commit.',
  schemas.merge, ({ project, target, source, target_commit, source_commit }) => repository.merge(project, target, source, target_commit, source_commit));

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try { await tools.close(); }
  finally { await repository.close(); }
}
function report(error: unknown) {
  process.stderr.write(`${String(error)}\n`);
  process.exitCode = 1;
}
process.stdin.once('end', () => { void shutdown().catch(report); });
process.once('SIGTERM', () => { process.stdin.pause(); void shutdown().catch(report); });
process.once('SIGINT', () => { process.stdin.pause(); void shutdown().catch(report); });
try { await tools.protocol.connect(new StdioServerTransport()); }
catch (error) { report(error); await shutdown(); }
