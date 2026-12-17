export const messageId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const slugPattern = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;
export const documentPathPattern = /^(?!.*\.\.)[a-z0-9](?:[a-z0-9_.-]{0,62}[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9_.-]{0,62}[a-z0-9])?)*(?![\s\S])/;

export function fileId(value: string) {
  if (!messageId.test(value)) throw new Error('Invalid message ID; use a lowercase UUID');
  return value;
}

export function channelDirectory(channel: string) {
  if (!slugPattern.test(channel)) throw new Error(`Invalid channel: ${channel}`);
  return `messages/${channel}`;
}

export function documentPath(value: string) {
  if (value.length > 240 || !documentPathPattern.test(value)) {
    throw new Error('Invalid document path');
  }
  return value;
}

export function isBody(value: string) {
  return Boolean(value.trim()) && Buffer.byteLength(value) <= 64 * 1024 && !value.includes('\0');
}

export function body(value: string) {
  if (!isBody(value)) {
    throw new Error('Invalid body: provide non-empty UTF-8 text up to 64 KiB without NUL');
  }
  return value;
}

export function json(value: unknown) {
  return JSON.stringify(value, null, 2) + '\n';
}
