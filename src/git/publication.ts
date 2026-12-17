import { assertActive, AxbusError, safeDiagnostic } from '../errors.js';
import type { BranchScope, PublicationWarning } from './contracts.js';

export type PushAttempt = { kind: 'accepted' }
  | { kind: 'rejected'; moved: boolean; diagnostic: string }
  | { kind: 'unknown'; diagnostic: string };
interface Observation { tip: string | null; contains: boolean }

export interface PublicationPort {
  push(): Promise<PushAttempt>;
  observe(): Promise<Observation>;
  updateCache(): Promise<void>;
}

type Candidate = BranchScope & { commit: string; previous: string | null };
export type PublishDecision = { published: true; warnings?: PublicationWarning[] } | { published: false };

export async function publishCommit(candidate: Candidate, port: PublicationPort, signal?: AbortSignal): Promise<PublishDecision> {
  assertActive(signal);
  const { project, branch, commit, previous } = candidate;
  let attempt: PushAttempt;
  try { attempt = await port.push(); }
  catch (error) { attempt = { kind: 'unknown', diagnostic: error instanceof Error ? error.message : String(error) }; }

  if (attempt.kind === 'accepted') {
    try { await port.updateCache(); }
    catch {
      return { published: true, warnings: [{ code: 'CACHE_UPDATE_FAILED', stage: 'cache',
        hint: 'The remote accepted this commit. Do not resubmit it; use a fresh read to refresh the local cache.' }] };
    }
    return { published: true };
  }

  const diagnostic = safeDiagnostic(attempt.diagnostic);
  if (attempt.kind === 'rejected' && !attempt.moved) throw new AxbusError('PUBLISH_REJECTED', `Remote rejected this publication: ${diagnostic}`,
    'Check the remote Git permissions and branch policy before trying again.', { project, branch });

  let observed: Observation | undefined;
  let retry_at: string | undefined;
  if (!signal?.aborted) {
    try { observed = await port.observe(); }
    catch (error) { if (error instanceof AxbusError) retry_at = error.recovery.retry_at; }
  }
  if (observed?.contains) return { published: true };
  if (attempt.kind === 'rejected') {
    if (observed && observed.tip !== previous) return { published: false };
    throw new AxbusError('STALE_SNAPSHOT', 'Remote rejected the old branch tip; this push did not publish',
      'After any backoff, call list_branches with fresh: true and review the new tip before submitting changes.',
      { stage: 'publish', project, branch, retry_at });
  }
  // An observation that does not yet contain the candidate is not proof that a dispatched push cannot land later.
  throw new AxbusError('PUBLISH_UNKNOWN', `Publication could not be confirmed: ${diagnostic}`,
    'Call publication_status with this project, branch, and candidate_commit as commit. Do not blindly replay writes; for send, reuse its original id and body.',
    { project, branch, candidate_commit: commit, retry_at });
}
