import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertActive, AxbusError, safeDiagnostic } from '../src/errors.js';
import { publishCommit, type PublicationPort } from '../src/git/publication.js';

const candidate = { project: 'axbus', branch: 'main', commit: '1'.repeat(40), previous: '0'.repeat(40) };
const unused = async (): Promise<never> => { throw new Error('Unexpected step'); };
const port: PublicationPort = { push: unused, observe: unused, updateCache: unused };

function errorWith(code: string, outcome: string, next: string) {
  return (error: unknown) => {
    assert.ok(error instanceof AxbusError);
    assert.equal(error.code, code);
    assert.equal(error.recovery.outcome, outcome);
    assert.equal(error.recovery.next, next);
    return true;
  };
}

test('a confirmed push with failed local bookkeeping is a published success', async () => {
  const observed = await publishCommit(candidate, {
    ...port, push: async () => ({ kind: 'accepted' }), updateCache: async () => { throw new Error('local ref lock'); },
  });
  assert.ok(observed.published);
  assert.equal(observed.warnings?.[0].code, 'CACHE_UPDATE_FAILED');
});

test('lost acknowledgement uses observation, never an automatic second push', async () => {
  let attempts = 0;
  const push: PublicationPort['push'] = async () => { attempts++; return { kind: 'unknown', diagnostic: 'connection lost' }; };
  assert.deepEqual(await publishCommit(candidate, { ...port, push, observe: async () => ({ tip: '2'.repeat(40), contains: true }) }), { published: true });
  await assert.rejects(publishCommit(candidate, { ...port, push, observe: async () => ({ tip: candidate.previous, contains: false }) }), (error) => {
    errorWith('PUBLISH_UNKNOWN', 'unknown', 'verify')(error);
    assert.equal((error as AxbusError).recovery.candidate_commit, candidate.commit);
    return true;
  });
  assert.equal(attempts, 2);
});

test('only explicit ref rejection can authorize rebuilding on a newer tip', async () => {
  const observed = await publishCommit(candidate, {
    ...port, push: async () => ({ kind: 'rejected', moved: true, diagnostic: 'stale info' }),
    observe: async () => ({ tip: '2'.repeat(40), contains: false }),
  });
  assert.deepEqual(observed, { published: false });
  await assert.rejects(publishCommit(candidate, {
    ...port, push: async () => ({ kind: 'rejected', moved: false, diagnostic: 'protected branch' }),
    observe: async () => assert.fail('Known rejection must not trigger a fetch'),
  }), errorWith('PUBLISH_REJECTED', 'none', 'stop'));
});

test('cancellation before a push is definite; after dispatch it is unknown', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(publishCommit(candidate, { ...port, push: async () => assert.fail('Cancelled request must not push') }, controller.signal),
    errorWith('CANCELLED', 'none', 'stop'));
  const active = new AbortController();
  await assert.rejects(publishCommit(candidate, { ...port,
    push: async () => { active.abort(); assertActive(active.signal); throw new Error('unreachable'); },
    observe: async () => assert.fail('Cancelled transport must not refresh in the background'),
  }, active.signal), errorWith('PUBLISH_UNKNOWN', 'unknown', 'verify'));
});

test('public diagnostics redact credential-shaped values and are bounded', () => {
  const report = safeDiagnostic('https://user:secret-value@example.test/repo?token=example-token Authorization: Bearer private-token ' + 'x'.repeat(1400));
  assert.doesNotMatch(report, /secret-value|example-token|private-token/);
  assert.match(report, /example\.test/);
  assert.equal(report.length, 1200);
});
