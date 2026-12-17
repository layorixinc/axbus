export interface Recovery {
  stage: 'validate' | 'queue' | 'prepare' | 'fetch' | 'publish' | 'cache';
  outcome: 'none' | 'unknown';
  next: 'fix_input' | 'discover' | 'wait' | 'refresh' | 'review' | 'verify' | 'stop';
  retry_at?: string;
  candidate_commit?: string;
  project?: string;
  branch?: string;
}

const recoveryByCode = {
  NOT_FOUND: { stage: 'prepare', outcome: 'none', next: 'discover' },
  CONFLICT: { stage: 'prepare', outcome: 'none', next: 'review' },
  INVALID_CURSOR: { stage: 'validate', outcome: 'none', next: 'fix_input' },
  STALE_SNAPSHOT: { stage: 'prepare', outcome: 'none', next: 'refresh' },
  MIGRATION_REQUIRED: { stage: 'prepare', outcome: 'none', next: 'review' },
  REMOTE_UNAVAILABLE: { stage: 'fetch', outcome: 'none', next: 'wait' },
  FORBIDDEN: { stage: 'prepare', outcome: 'none', next: 'stop' },
  CANCELLED: { stage: 'prepare', outcome: 'none', next: 'stop' },
  PUBLISH_REJECTED: { stage: 'publish', outcome: 'none', next: 'stop' },
  PUBLISH_UNKNOWN: { stage: 'publish', outcome: 'unknown', next: 'verify' },
} as const satisfies Record<string, Recovery>;

export class AxbusError extends Error {
  readonly recovery: Recovery;

  constructor(readonly code: keyof typeof recoveryByCode, message: string, readonly hint: string, recovery?: Partial<Recovery>) {
    super(message);
    this.recovery = { ...recoveryByCode[code], ...recovery };
  }
}

export function assertActive(signal?: AbortSignal, stage: Recovery['stage'] = 'prepare') {
  if (signal?.aborted) throw new AxbusError('CANCELLED', 'Call cancelled before publication',
    'No remote write was sent by this attempt. Start a new call only if the operation is still needed.', { stage });
}

export function safeDiagnostic(value: string, limit = 1200) {
  return value
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/?#\s@]+@/gi, '$1[redacted]@')
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [redacted]')
    .replace(/((?:access[-_]?token|auth(?:orization)?|api[-_]?key|private[-_]?key|credential|token|secret|password)\s*[:=]\s*)[^\s&#,;}]+/gi, '$1[redacted]')
    .slice(0, limit).trim();
}
