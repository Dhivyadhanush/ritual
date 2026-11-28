import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPEN_PORT = 4850 + Math.floor(Math.random() * 100);
const AUTH_PORT = 4950 + Math.floor(Math.random() * 100);
const OPEN_BASE = `http://127.0.0.1:${OPEN_PORT}`;
const AUTH_BASE = `http://127.0.0.1:${AUTH_PORT}`;

const PASSWORD = 'security-test-password';
const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(PASSWORD, salt, 32);
const HASH = `scrypt:${salt.toString('base64')}:${hash.toString('base64')}`;

const procs = [];
let openDir;
let authDir;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer(base, label) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error(`${label} test server did not start`);
}

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const key of [
    'NTFY_URL',
    'NTFY_TOPIC',
    'NTFY_TOKEN',
    'NTFY_MIN_PRIORITY',
    'HEALTH_BASE_URL',
    'HEALTH_NAME',
    'ACTION_TOKEN',
    'AUTH_USER',
    'AUTH_PASSWORD_HASH',
    'DASHBOARD_USER',
    'DASHBOARD_PASS',
    'WEATHER_STATE_FILE',
    'ALLOW_INSECURE',
    'TRUST_PROXY',
  ]) {
    delete env[key];
  }
  return { ...env, HOST: '127.0.0.1', NTFY_DRY_RUN: 'true', ...extra };
}

function startServer(env, label) {
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', () => {});
  procs.push(proc);
  return waitForServer(env.BASE, label);
}

function nonLoopbackIPv4() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if ((entry.family === 'IPv4' || entry.family === 4) && !entry.internal) {
        return entry.address;
      }
    }
  }
  return null;
}

function postFrom(localAddress, pathname, fields, headers = {}) {
  const body = new URLSearchParams(fields).toString();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: AUTH_PORT,
        path: pathname,
        method: 'POST',
        localAddress,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test.before(async () => {
  openDir = await mkdtemp(path.join(os.tmpdir(), 'ritual-security-open-'));
  authDir = await mkdtemp(path.join(os.tmpdir(), 'ritual-security-auth-'));
  await startServer(
    cleanEnv({ PORT: String(OPEN_PORT), DATA_DIR: openDir, BASE: OPEN_BASE }),
    'open',
  );
  await startServer(
    cleanEnv({
      PORT: String(AUTH_PORT),
      DATA_DIR: authDir,
      BASE: AUTH_BASE,
      AUTH_USER: 'tester',
      AUTH_PASSWORD_HASH: HASH,
    }),
    'auth',
  );
});

test.after(async () => {
  for (const proc of procs) proc.kill('SIGTERM');
  await sleep(150);
  if (openDir) await rm(openDir, { recursive: true, force: true });
  if (authDir) await rm(authDir, { recursive: true, force: true });
});

test('check-in rejects non-date input and never reflects markup', async () => {
  const evil = '2026-01-01<script>alert(document.domain)</script>';
  const res = await fetch(
    `${OPEN_BASE}/a/checkin?id=sunlight&done=1&date=${encodeURIComponent(evil)}`,
    { headers: { Accept: 'text/html' } },
  );
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const body = await res.text();
  assert.ok(!body.includes('<script>'));
  assert.ok(!body.includes('alert('));
  assert.match(body, /Invalid date/);

  const invalidDay = await fetch(
    `${OPEN_BASE}/a/checkin?id=sunlight&done=1&date=2026-02-30`,
    { headers: { Accept: 'text/html' } },
  );
  assert.equal(invalidDay.status, 400);
  assert.match(await invalidDay.text(), /Invalid date/);

  const history = await fetch(`${OPEN_BASE}/api/history?days=730`);
  const { history: days } = await history.json();
  assert.ok(days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date)));
  assert.ok(!days.some((d) => d.date === evil));
});

test('check-in still returns HTML for a valid past date', async () => {
  const date = '2020-01-02';
  const res = await fetch(
    `${OPEN_BASE}/a/checkin?id=sunlight&done=1&date=${date}`,
    { headers: { Accept: 'text/html' } },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const body = await res.text();
  assert.ok(body.includes(date));
  assert.ok(body.includes('Ticked'));
});

test('action endpoints are denied when login is enabled but no action token is set', async () => {
  const water = await fetch(`${AUTH_BASE}/a/water?delta=0`, { method: 'POST' });
  assert.equal(water.status, 401);

  const checkin = await fetch(`${AUTH_BASE}/a/checkin?id=sunlight&done=1`);
  assert.equal(checkin.status, 401);
});

test('untrusted X-Forwarded-For does not bypass the login rate limit', async (t) => {
  const localAddress = nonLoopbackIPv4();
  if (!localAddress) {
    t.skip('no non-loopback IPv4 address available');
    return;
  }

  let last;
  for (let i = 0; i < 9; i += 1) {
    last = await postFrom(
      localAddress,
      '/login',
      { username: 'tester', password: 'wrong', next: '/' },
      { 'X-Forwarded-For': `203.0.113.${i + 1}` },
    );
  }

  assert.equal(last.status, 302);
  assert.match(last.location, /^\/login\?error=rate/);
});
