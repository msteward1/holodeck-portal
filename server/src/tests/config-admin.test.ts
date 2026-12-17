/**
 * Unregistering a configuration: jobs that ran for it (an inventory read, a precheck) must not block it, a running job
 * or a capacity profile that uses it does, with a clear reason.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-cfgadmin-'));
process.env.HP_DATA_DIR = path.join(tmp, 'data');
process.env.HP_ETC_DIR = path.join(tmp, 'etc');
process.env.HP_HOLODECK_ROOT = path.join(tmp, 'holo');
process.env.HP_PUBLIC_URL = 'https://portal.test';
process.env.HP_SYSTEMD_RUN = '0';
process.env.HP_LOG_LEVEL = 'silent';
process.env.HP_WEB_DIST = path.join(tmp, 'no-web');
fs.mkdirSync(process.env.HP_ETC_DIR, { recursive: true });

const { run, get } = await import('../db.js');
const { hashPassword } = await import('../crypto.js');
const { buildApp } = await import('../app.js');
const { resetLoginCounters } = await import('../auth/session.js');

const app = await buildApp();
after(() => app.close());
const H = { 'x-holoportal': '1' };
const PW = 'correct horse battery';
run('INSERT INTO users (id, username, role, first_name, last_name, password_hash) VALUES (1, ?, ?, ?, ?, ?)', 'admin', 'admin', 'A', 'D', await hashPassword(PW));
run("INSERT INTO configs (id, config_id, name) VALUES (1, 'aaaa', 'Typo'), (2, 'bbbb', 'Profiled')");
run("INSERT INTO capacity_profiles (id, name, config_id, datacenter, cluster, datastore, mgmt_network, trunk_a, trunk_b) VALUES (1, 'Single host', 2, 'DC', '', 'DS1', 'Mgmt', 'TrunkA1', 'TrunkB1')");
const job = (id: string, configId: number, status: string) =>
  run("INSERT INTO jobs (id, type, config_id, user_id, status, params) VALUES (?, 'vcenter-inventory', ?, 1, ?, '{}')", id, configId, status);

async function admin() {
  resetLoginCounters();
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: H, payload: { username: 'admin', password: PW } });
  const raw = res.headers['set-cookie'];
  return (Array.isArray(raw) ? raw : [String(raw)]).find((c) => c.startsWith('hp_session=') && !c.startsWith('hp_session=;'))!.split(';')[0];
}
const unregister = async (id: number) => app.inject({ method: 'DELETE', url: `/api/admin/configs/${id}`, headers: { ...H, cookie: await admin() } });

test('a running job blocks unregistering; finished jobs don\'t, and keep their history', async () => {
  job('j-running', 1, 'running');
  const busy = await unregister(1);
  assert.equal(busy.statusCode, 409, busy.body);
  assert.match(busy.json().error, /still running/);
  run("UPDATE jobs SET status = 'failed' WHERE id = 'j-running'");
  job('j-done', 1, 'succeeded');
  const ok = await unregister(1);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(get('SELECT 1 FROM configs WHERE id = 1'), undefined);
  assert.equal(get<{ config_id: number | null }>("SELECT config_id FROM jobs WHERE id = 'j-done'")?.config_id, null, 'job kept, reference cleared');
});

test('a capacity profile that uses the configuration blocks unregistering, by name', async () => {
  const res = await unregister(2);
  assert.equal(res.statusCode, 409, res.body);
  assert.match(res.json().error, /Capacity profile 'Single host' uses this configuration/);
  assert.ok(get('SELECT 1 FROM configs WHERE id = 2'));
});
