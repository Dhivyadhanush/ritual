import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPEN_PORT = 4850 + Math.floor(Math.random() * 100);
const AUTH_PORT = 4950 + Math.floor(Math.random() * 100);
const SECURE_PORT = 5050 + Math.floor(Math.random() * 100);
const OPEN_BASE = `http://127.0.0.1:${OPEN_PORT}`;
const AUTH_BASE = `http://127.0.0.1:${AUTH_PORT}`;
const SECURE_BASE = `http://127.0.0.1:${SECURE_PORT}`;

const PASSWORD = 'security-test-password';
const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(PASSWORD, salt, 32);
const HASH = `scrypt:${salt.toString('base64')}:${hash.toString('base64')}`;
const WATCH_TOKEN = 'watch-test-token';
const EXPECTED_CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

const procs = [];
let openDir;
let authDir;
let secureDir;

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
    'SECURE_COOKIES',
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
  secureDir = await mkdtemp(path.join(os.tmpdir(), 'ritual-security-secure-'));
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
  await startServer(
    cleanEnv({
      PORT: String(SECURE_PORT),
      DATA_DIR: secureDir,
      BASE: SECURE_BASE,
      AUTH_USER: 'tester',
      AUTH_PASSWORD_HASH: HASH,
      SECURE_COOKIES: '1',
    }),
    'secure-cookies',
  );
});

test.after(async () => {
  for (const proc of procs) proc.kill('SIGTERM');
  await sleep(150);
  if (openDir) await rm(openDir, { recursive: true, force: true });
  if (authDir) await rm(authDir, { recursive: true, force: true });
  if (secureDir) await rm(secureDir, { recursive: true, force: true });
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

function assertSecurityHeaders(res) {
  assert.equal(res.headers.get('content-security-policy'), EXPECTED_CSP);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
}

test('security headers are set on JSON and static HTML responses', async () => {
  const json = await fetch(`${OPEN_BASE}/api/health`);
  assert.equal(json.status, 200);
  assertSecurityHeaders(json);
  await json.json();

  const html = await fetch(`${OPEN_BASE}/`);
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /^text\/html/);
  assertSecurityHeaders(html);
  const body = await html.text();
  assert.match(body, /<script src="\/app\.js"/);
});

test('login page allows only its own inline script by hash', async () => {
  const res = await fetch(`${AUTH_BASE}/login`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');

  const html = await readFile(path.join(ROOT, 'public/login.html'), 'utf8');
  const inline = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(inline, 'login.html is expected to keep its inline script');
  const digest = crypto.createHash('sha256').update(inline).digest('base64');

  const csp = res.headers.get('content-security-policy');
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes(`'sha256-${digest}'`), 'CSP hash must match the served inline script');
  assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"));
});

test('SECURE_COOKIES=1 forces Secure on session and logout cookies', async () => {
  const login = await fetch(`${SECURE_BASE}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'tester', password: PASSWORD, next: '/' }).toString(),
  });
  assert.equal(login.status, 302);
  const setCookie = login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie');
  assert.ok(setCookie, 'login should set a session cookie');
  assert.match(setCookie, /^ritual_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /; Secure/, 'SECURE_COOKIES=1 must add Secure without a forwarded proto');

  const session = setCookie.split(';')[0];
  const logout = await fetch(`${SECURE_BASE}/logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: session },
  });
  assert.equal(logout.status, 302);
  const clearCookie = logout.headers.getSetCookie?.()[0] ?? logout.headers.get('set-cookie');
  assert.ok(clearCookie, 'logout should clear the session cookie');
  assert.match(clearCookie, /Max-Age=0/);
  assert.match(clearCookie, /; Secure/);
});

test('watch ingest rejects a bad token and accepts header/query tokens', async () => {
  const saved = await fetch(`${OPEN_BASE}/api/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: { watch: { token: WATCH_TOKEN } } }),
  });
  assert.equal(saved.status, 200);
  const config = await saved.json();
  assert.equal(config.config.watch.tokenSet, true);

  const post = (pathname, headers = {}) =>
    fetch(`${OPEN_BASE}${pathname}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ steps: 1234 }),
    });

  const missing = await post('/api/watch');
  assert.equal(missing.status, 401);

  const wrong = await post('/api/watch', { 'X-Watch-Token': `${WATCH_TOKEN}-nope` });
  assert.equal(wrong.status, 401);

  const viaHeader = await post('/api/watch', { 'X-Watch-Token': WATCH_TOKEN });
  assert.equal(viaHeader.status, 200);
  const headerBody = await viaHeader.json();
  assert.equal(headerBody.ok, true);
  assert.equal(headerBody.watch.steps, 1234);

  const viaQuery = await post(`/api/watch?token=${encodeURIComponent(WATCH_TOKEN)}`);
  assert.equal(viaQuery.status, 200);
  const queryBody = await viaQuery.json();
  assert.equal(queryBody.watch.steps, 1234);

  for (const name of ['state.json', 'logs.json', 'config.json']) {
    const mode = (await stat(path.join(openDir, name))).mode & 0o777;
    assert.equal(mode, 0o600, `${name} should not be world-readable`);
  }
});
