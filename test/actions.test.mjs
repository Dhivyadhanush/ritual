import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_TOKEN_TTL_SECONDS,
  signAction,
  verifyActionToken,
} from '../src/actions.js';

const SECRET = 'test-action-signing-secret';
const NOW = 1_700_000_000_000; // fixed clock so expiry assertions are exact

function params(init) {
  return new URLSearchParams(init);
}

test('signed action tokens verify for the exact action', () => {
  const query = params({ id: 'no-fap', done: '1', date: '2026-11-29' });
  const token = signAction(SECRET, '/a/checkin', query, { now: NOW });
  assert.match(token, /^v1\.\d+\.([A-Za-z0-9_-]+)$/);
  assert.equal(ACTION_TOKEN_TTL_SECONDS, 7 * 24 * 60 * 60);
  const exp = Number(token.split('.')[1]);
  assert.equal(exp, Math.floor(NOW / 1000) + ACTION_TOKEN_TTL_SECONDS);
  assert.equal(verifyActionToken(SECRET, '/a/checkin', query, token, { now: NOW }), true);
});

test('verification ignores query order and the token parameter itself', () => {
  const token = signAction(SECRET, '/a/water', { delta: '1' }, { now: NOW });
  const reordered = params('t=' + token + '&delta=1');
  assert.equal(verifyActionToken(SECRET, '/a/water', reordered, token, { now: NOW }), true);
});

test('duplicate keys are covered deterministically', () => {
  const query = params('tag=a&tag=b&tag=a');
  const token = signAction(SECRET, '/a/water', query, { now: NOW });
  assert.equal(verifyActionToken(SECRET, '/a/water', params('tag=b&tag=a&tag=a'), token, { now: NOW }), true);
  assert.equal(verifyActionToken(SECRET, '/a/water', params('tag=a&tag=a&tag=b'), token, { now: NOW }), true);
  assert.equal(verifyActionToken(SECRET, '/a/water', params('tag=a&tag=b'), token, { now: NOW }), false);
  assert.equal(verifyActionToken(SECRET, '/a/water', params('tag=a&tag=b&tag=c'), token, { now: NOW }), false);
});

test('tampered parameters are rejected', () => {
  const query = params({ id: 'no-fap', done: '1', date: '2026-11-29' });
  const token = signAction(SECRET, '/a/checkin', query, { now: NOW });

  assert.equal(
    verifyActionToken(SECRET, '/a/checkin', params({ id: 'no-fap', done: '0', date: '2026-11-29' }), token, { now: NOW }),
    false,
    'flipping done must fail',
  );
  assert.equal(
    verifyActionToken(SECRET, '/a/checkin', params({ id: 'no-fap', done: '1', date: '2026-11-30' }), token, { now: NOW }),
    false,
    'changing the date must fail',
  );
  assert.equal(
    verifyActionToken(SECRET, '/a/checkin', params({ id: 'no-fap', done: '1', date: '2026-11-29', extra: '1' }), token, { now: NOW }),
    false,
    'adding a parameter must fail',
  );
});

test('a token is scoped to its pathname', () => {
  const query = params({ delta: '1' });
  const token = signAction(SECRET, '/a/water', query, { now: NOW });
  assert.equal(verifyActionToken(SECRET, '/a/checkin', query, token, { now: NOW }), false);
  assert.equal(verifyActionToken(SECRET, '/a/water/', query, token, { now: NOW }), false);
});

test('a signed link cannot be replayed for a different habit or date', () => {
  const token = signAction(
    SECRET,
    '/a/checkin',
    { id: 'no-fap', done: '1', date: '2026-11-29' },
    { now: NOW },
  );
  assert.equal(
    verifyActionToken(SECRET, '/a/checkin', { id: 'sugar', done: '1', date: '2026-11-29' }, token, { now: NOW }),
    false,
  );
  assert.equal(
    verifyActionToken(SECRET, '/a/checkin', { id: 'no-fap', done: '1', date: '2026-11-28' }, token, { now: NOW }),
    false,
  );
});

test('expired tokens are rejected but remain valid at the exact expiry second', () => {
  const query = params({ delta: '1' });
  const token = signAction(SECRET, '/a/water', query, { now: NOW, ttlSeconds: 60 });
  const exp = Number(token.split('.')[1]);
  assert.equal(verifyActionToken(SECRET, '/a/water', query, token, { now: exp * 1000 }), true);
  assert.equal(verifyActionToken(SECRET, '/a/water', query, token, { now: exp * 1000 + 1 }), false);
  assert.equal(verifyActionToken(SECRET, '/a/water', query, token, { now: NOW }), true);
});

test('a token signed with another secret is rejected', () => {
  const query = params({ delta: '1' });
  const token = signAction(SECRET, '/a/water', query, { now: NOW });
  assert.equal(verifyActionToken('other-secret', '/a/water', query, token, { now: NOW }), false);
  assert.equal(verifyActionToken('', '/a/water', query, token, { now: NOW }), false);
});

test('malformed tokens fail closed instead of throwing', () => {
  const query = params({ delta: '1' });
  const valid = signAction(SECRET, '/a/water', query, { now: NOW });
  const [, exp, sig] = valid.split('.');
  const malformed = [
    undefined,
    null,
    123,
    {},
    '',
    'not-a-token',
    `v2.${exp}.${sig}`,
    `v1.${exp}`,
    `v1..${sig}`,
    `v1.abc.${sig}`,
    `v1.-1.${sig}`,
    `v1.${exp}.${sig}.extra`,
    `v1.${exp}.${sig}!`,
    `v1.${exp}.`,
    `v1.${exp}.not-base64url!`,
    `v1.99999999999999999999.${sig}`,
  ];
  for (const token of malformed) {
    assert.equal(
      verifyActionToken(SECRET, '/a/water', query, token, { now: NOW }),
      false,
      `expected ${String(token)} to be rejected`,
    );
  }
});

test('tampered signature bytes are rejected', () => {
  const query = params({ delta: '1' });
  const token = signAction(SECRET, '/a/water', query, { now: NOW });
  const [version, exp, sig] = token.split('.');
  const flipped = `${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
  assert.equal(
    verifyActionToken(SECRET, '/a/water', query, `${version}.${exp}.${flipped}`, { now: NOW }),
    false,
  );
});

test('signAction requires a non-empty secret', () => {
  assert.throws(() => signAction('', '/a/water', { delta: '1' }), /secret/i);
  assert.throws(() => signAction(undefined, '/a/water', { delta: '1' }), /secret/i);
});
