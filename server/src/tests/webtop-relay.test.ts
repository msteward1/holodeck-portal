/**
 * Webtop gateway relays as real processes: a transfer or removal must end connections that are already open, not
 * only refuse new ones. socat forks a worker per connection; stopping just the listener would leave those running.
 * A stand-in replaces the SSH leg with `cat` (an echo), so no router is needed. Skipped where socat isn't installed.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const hasSocat = spawnSync('socat', ['-V']).status === 0;
const skip = !hasSocat && 'socat not installed';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-relay-'));
process.env.HP_DATA_DIR = path.join(tmp, 'data');
process.env.HP_ETC_DIR = path.join(tmp, 'etc');
process.env.HP_HOLODECK_ROOT = path.join(tmp, 'holo');
process.env.HP_PUBLIC_URL = 'https://portal.test';
process.env.HP_SYSTEMD_RUN = '0';
process.env.HP_RELAY_MODE = 'process';
process.env.HP_LOG_LEVEL = 'silent';
process.env.HP_WEB_DIST = path.join(tmp, 'no-web');
fs.mkdirSync(process.env.HP_ETC_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.HP_ETC_DIR, 'webtop-gateway.token'), 'f'.repeat(64));
// The relay as the portal starts it, with `cat` in place of the ssh command (keeps the listener argument).
const standIn = path.join(tmp, 'socat-stand-in.sh');
fs.writeFileSync(standIn, '#!/bin/sh\nexec socat "$1" EXEC:cat\n', { mode: 0o755 });
process.env.HP_RELAY_SOCAT = standIn;

const { run } = await import('../db.js');
const { hashPassword } = await import('../crypto.js');
const { buildApp } = await import('../app.js');
const { updateSettings, getSettings } = await import('../settings.js');
const { resetLoginCounters } = await import('../auth/session.js');
const { getRouter } = await import('../holorouters.js');
const gw = await import('../webtop-gateway.js');

const app = await buildApp();
const H = { 'x-holoportal': '1' };
const PW = 'correct horse battery';
for (const [id, name, role] of [
  [1, 'admin', 'admin'],
  [2, 'alice', 'user'],
  [3, 'bob', 'user'],
] as const) {
  run('INSERT INTO users (id, username, role, first_name, last_name, password_hash) VALUES (?, ?, ?, ?, ?, ?)', id, name, role, name, 'T', await hashPassword(PW));
}
run("INSERT INTO configs (id, config_id, name, entitle_all) VALUES (1, 'test', 'Test', 1)");
// Slot 9 → relay port 31009 on 127.0.0.1.
run("INSERT INTO holorouters (id, name, address, mgmt_ip, slot, origin, status, inspection) VALUES (9, 'hr9', '192.0.2.9', '192.0.2.9', 9, 'deployed', 'ready', '{}')");
run(
  `INSERT INTO labs (id, instance_id, name, owner_id, config_id, slot, sites, version, mode, status, power_state, lease_expires_at, holorouter_id)
   VALUES (1, 'a9', 'Lab', 2, 1, 9, '[]', '9.1.0.0', 'VVF', 'ready', 'on', ?, 9)`,
  new Date(Date.now() + 86400_000).toISOString(),
);
updateSettings('holorouters', { ...getSettings().holorouters, webtopGateway: { enabled: true, defaultMode: 'portal' } });
const PORT = gw.upstreamPort({ slot: 9 });

after(async () => {
  await gw.stopAllRelays();
  await app.close();
});

async function login(username: string) {
  resetLoginCounters();
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: H, payload: { username, password: PW } });
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : [String(raw)];
  return list.find((c) => c.startsWith('hp_session=') && !c.startsWith('hp_session=;'))!.split(';')[0];
}

/** An open connection through the relay; `echo` resolves with the reply, or null once the connection is gone. */
async function connect() {
  for (let i = 0; i < 50; i++) {
    const sock = await new Promise<net.Socket | null>((resolve) => {
      const s = net.connect(PORT, '127.0.0.1', () => resolve(s));
      s.once('error', () => resolve(null));
    });
    if (sock) {
      let closed = false;
      sock.on('close', () => (closed = true));
      sock.on('error', () => (closed = true));
      const echo = (text: string) =>
        new Promise<string | null>((resolve) => {
          if (closed) return resolve(null);
          const timer = setTimeout(() => resolve(null), 2000);
          sock.once('data', (d) => (clearTimeout(timer), resolve(d.toString())));
          sock.once('close', () => (clearTimeout(timer), resolve(null)));
          sock.write(text);
        });
      // The listener may accept before the worker is ready; a round trip proves the whole path.
      if ((await echo('ping')) === 'ping') return { sock, echo, closed: () => closed };
      sock.destroy();
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('relay never accepted a connection');
}

async function waitClosed(c: { closed: () => boolean }, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end && !c.closed(); ) await new Promise((r) => setTimeout(r, 50));
  return c.closed();
}

test('a transfer ends the former owner\'s open connection; a new one still works', { skip }, async () => {
  await gw.syncRelays([getRouter(9)!]);
  const before = await connect();
  const admin = await login('admin');
  const t = await app.inject({ method: 'PATCH', url: '/api/labs/1', headers: { ...H, cookie: admin }, payload: { ownerId: 3 } });
  assert.equal(t.statusCode, 200, t.body);
  assert.equal(t.json().warning, undefined, 'revocation confirmed');
  assert.ok(await waitClosed(before), 'the connection opened before the transfer was closed');
  assert.equal(await before.echo('still there?'), null, 'no bytes pass on the old connection');
  const fresh = await connect();
  assert.equal(await fresh.echo('hello'), 'hello');
  fresh.sock.destroy();
});

test('ending sessions (as after a removal) closes every open connection, not just one', { skip }, async () => {
  await gw.syncRelays([getRouter(9)!]);
  const a = await connect();
  const b = await connect();
  assert.equal(await gw.dropWebtopSessions(getRouter(9)!), true);
  assert.ok(await waitClosed(a));
  assert.ok(await waitClosed(b));
  const fresh = await connect();
  fresh.sock.destroy();
});

test('switching the router to direct stops the relay together with its open connections', { skip }, async () => {
  await gw.syncRelays([getRouter(9)!]);
  const c = await connect();
  run("UPDATE holorouters SET webtop_mode = 'direct' WHERE id = 9");
  await gw.syncRelays([getRouter(9)!]);
  assert.ok(await waitClosed(c));
  await assert.rejects(
    new Promise((resolve, reject) => {
      const s = net.connect(PORT, '127.0.0.1', () => (s.destroy(), resolve(true)));
      s.once('error', reject);
    }),
  );
  run('UPDATE holorouters SET webtop_mode = NULL WHERE id = 9');
});
