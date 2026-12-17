import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { safeDiagnostic, type Recovery } from '../errors.js';

export type Issue = { field: string; message: string; hint: string; suggestion?: string };
type Parameters = { required: string[]; optional: string[] };

export function toolError(code: string, message: string, hint: string, recovery: Recovery,
  detail?: { issues: Issue[]; parameters: Parameters }): CallToolResult {
  const error = { code, message: safeDiagnostic(message), hint: safeDiagnostic(hint), ...recovery, ...detail };
  const structuredContent = { ok: false, error };
  return { isError: true, structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
}

export function closestName(input: string, options: readonly string[]) {
  if (input.length < 2 || input.length > 80) return;
  let best = input.length < 5 ? 2 : 3;
  let candidate: string | undefined;
  for (const option of options) {
    if (Math.abs(input.length - option.length) > best) continue;
    const row = Array.from({ length: option.length + 1 }, (_, i) => i);
    for (let i = 1; i <= input.length; i++) {
      let diagonal = row[0];
      row[0] = i;
      for (let j = 1; j <= option.length; j++) {
        const above = row[j];
        row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + (input[i - 1] === option[j - 1] ? 0 : 1));
        diagonal = above;
      }
    }
    const distance = row[option.length];
    if (distance === best) candidate = undefined;
    if (distance < best) { best = distance; candidate = option; }
  }
  return candidate;
}