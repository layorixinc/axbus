import { objectId, type BranchScope, type SnapshotQuery, type StoredFile, type VersionedStorage } from '../git/contracts.js';
import { AxbusError } from '../errors.js';
import { page, readCursor, type PageQuery } from './pagination.js';
import { body, channelDirectory, fileId, json, messageId, slugPattern } from './validation.js';

type Message = { id: string; sender: string; body: string; reply_to?: string };
type MessageInput = BranchScope & { channel: string; id: string; body: string };

function decode(file: StoredFile, id: string): Message {
  const value: unknown = JSON.parse(file.text);
  if (typeof value !== 'object' || value === null || !('id' in value) || value.id !== id ||
      !('sender' in value) || typeof value.sender !== 'string' || !('body' in value) || typeof value.body !== 'string' ||
      ('reply_to' in value && (typeof value.reply_to !== 'string' || !messageId.test(value.reply_to)))) {
    throw new Error(`Invalid stored message: ${id}`);
  }
  return { id, sender: value.sender, body: value.body, reply_to: 'reply_to' in value ? value.reply_to as string : undefined };
}

export class Messages {
  constructor(private storage: VersionedStorage, private agent: string) {}

  async send({ project, id, channel, branch, reply_to, body: content }: MessageInput & { reply_to?: string }) {
    const dir = channelDirectory(channel);
    const path = `${dir}/${fileId(id)}.json`;
    const text = json({ id, sender: this.agent, body: body(content), reply_to });
    const written = await this.storage.write({ project, branch, path, summary: `message(${channel}): ${id}`,
      revise: async (current, tip) => {
        if (current && current.text !== text) {
          // A retry can arrive after the author edited the original message.
          const original = await this.storage.originalFile(tip!, path);
          if (original?.text !== text) throw new AxbusError('CONFLICT', 'Message ID already used with different content', 'Use a new UUID for a new message; reuse the original ID and body only for a retry.');
          return current.text;
        }
        if (!current && reply_to && (reply_to === id || !(await this.storage.file(tip, `${dir}/${fileId(reply_to)}.json`)))) {
          throw new AxbusError('NOT_FOUND', 'Reply target not found in this channel and branch', 'Call read for the same project, branch, and channel; use one of its message IDs as reply_to.');
        }
        return text;
      },
    });
    return { ...written, id };
  }

  edit({ project, branch, channel, id, expected_revision, body: content }: MessageInput & { expected_revision: string }) {
    const path = `${channelDirectory(channel)}/${fileId(id)}.json`;
    return this.storage.write({ project, branch, path, summary: `edit(${channel}): ${id}`,
      revise: (current) => {
        if (!current) throw new AxbusError('NOT_FOUND', 'Message not found', 'Call read in the intended project, branch, and channel to find its ID.');
        const message = decode(current, id);
        if (message.sender !== this.agent) throw new AxbusError('FORBIDDEN', 'Only the message author may edit it through axbus', 'Send a reply instead of editing another agent’s message.');
        const text = json({ ...message, body: body(content) });
        if (current.text !== text && current.revision !== objectId(expected_revision)) {
          throw new AxbusError('CONFLICT', 'Message revision conflict', 'Call read again and use that message’s current revision as expected_revision.');
        }
        return text;
      },
    });
  }

  async listChannels(input: SnapshotQuery) {
    const { project, branch } = input;
    const { commit, sync } = await this.storage.view(input);
    if (!commit) throw new AxbusError('NOT_FOUND', `Branch not found: ${project}/${branch}`, 'Call list_branches; use init if the project has not been created.');
    const names = new Set<string>();
    for (const path of await this.storage.listFiles(commit, 'messages')) {
      const [, channel, file, nested] = path.split('/');
      if (nested === undefined && slugPattern.test(channel ?? '') && file?.endsWith('.json') && messageId.test(file.slice(0, -5))) names.add(channel);
    }
    return { project, branch, commit, channels: [...names].sort().map((channel) => ({ channel })), sync };
  }

  async read(input: PageQuery & { channel: string; since?: string }) {
    const { project, branch, channel } = input;
    const directory = channelDirectory(channel);
    const position = readCursor(input, 'read', channel, input.since);
    const since = position?.since ?? input.since;
    const { commit, sync } = await this.storage.view({ ...input, at: position?.commit ?? input.at });
    if (!commit) throw new AxbusError('NOT_FOUND', `Branch not found: ${project}/${branch}`, 'Call list_branches; use init if the project has not been created.');
    const candidates = new Set((await this.storage.listFiles(commit, directory, since)).filter((path) => {
      const id = path.slice(directory.length + 1, -5);
      return messageId.test(id) && path === `${directory}/${id}.json`;
    }));
    const ordered = [];
    // A message first becomes visible on this branch at its addition or the merge that brings it in.
    if (candidates.size) {
      const arrivals = await this.storage.arrivalOrder(commit, directory);
      for (const path of arrivals.reverse()) if (candidates.delete(path)) ordered.push(path);
      ordered.reverse();
      if (candidates.size) throw new Error('Message history incomplete for this snapshot');
    }
    const { items, nextCursor } = page(ordered, (path) => path, input, {
      collection: 'read', filter: channel, commit, since, after: position?.after,
    });
    const messages = [];
    for (const path of items) {
      const file = (await this.storage.file(commit, path))!;
      messages.push({ ...decode(file, path.slice(directory.length + 1, -5)), revision: file.revision });
    }
    return { project, branch, channel, commit, messages, next_cursor: nextCursor, sync };
  }
}
