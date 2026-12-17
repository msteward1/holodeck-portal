// Resetting a Holorouter (Holodeck's Reset-HoloRouter): who may, the jobs it runs, and HP-ResetRouter itself.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

mock.method(os, 'networkInterfaces', () => ({
  eth0: [{ address: '198.51.100.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '198.51.100.10/24' }],
}));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-reset-'));
const psDir = path.join(tmp, 'ps');
const holoRoot = path.join(tmp, 'holodeck-runtime');
fs.mkdirSync(psDir);
fs.mkdirSync(path.join(holoRoot, 'config'), { recursive: true });
// Fake runners: the reset reports the router's boot id; the wait in the portal succeeds; anything else (the router
// check that follows) keeps running, so it never reaches out to a router.
fs.writeFileSync(
  path.join(psDir, 'run-remote-job.sh'),
  `#!/bin/bash
if grep -q HP-ResetRouter "$1/job.json"; then echo '{"reset":{"bootId":"boot-1"}}' > "$1/result.json"; echo 0 > "$1/exitcode"; else sleep 30; fi
`,
  { mode: 0o755 },
);
fs.writeFileSync(path.join(psDir, 'run-job.sh'), '#!/bin/bash\nif grep -q HP-WaitRouterReset "$1/job.json"; then echo 0 > "$1/exitcode"; else sleep 30; fi\n', { mode: 0o755 });
process.env.HP_DATA_DIR = path.join(tmp, 'data');
process.env.HP_PS_DIR = psDir;
process.env.HP_HOLODECK_ROOT = holoRoot;
process.env.HP_SYSTEMD_RUN = '0';

const { run, get } = await import('../db.js');
const { getRouter, resetRouter, evaluate } = await import('../holorouters.js');
const { startJobLoop, stopJobLoop } = await import('../holodeck/jobs.js');

run("INSERT INTO users (id, username, role, first_name, last_name) VALUES (1, 'admin', 'admin', 'A', 'D')");
run("INSERT INTO configs (id, config_id, name, entitle_all) VALUES (1, 'test', 'Test', 1)");
const inspection = JSON.stringify({ holodeckVersion: '9.1.1.0', webtop: { ok: true }, kubernetes: { reachable: true, notReady: [] }, nics: [{ name: 'eth1', present: true }, { name: 'eth2', present: true }] });
for (const [id, status] of [[1, 'ready'], [2, 'ready'], [3, 'deploying'], [4, 'onboarding']] as const) {
  run(
    `INSERT INTO holorouters (id, name, address, mgmt_ip, slot, origin, status, inspection) VALUES (?, ?, ?, ?, ?, 'imported', ?, ?)`,
    id, `hr${id}`, `192.0.2.${id}`, `192.0.2.${id}`, id, status, inspection,
  );
}
// Direct webtop access: no firewall change is sent to these routers after the reset.
run("UPDATE holorouters SET webtop_mode = 'direct'");
const admin = () => get<import('../labs.js').UserRow>('SELECT * FROM users WHERE id = 1')!;
const jobSpec = (id: string) => JSON.parse(fs.readFileSync(path.join(process.env.HP_DATA_DIR!, 'jobs', id, 'job.json'), 'utf8'));

test('a reset is refused while the router has a lab or another job, or is busy', () => {
  run("INSERT INTO labs (id, name, owner_id, config_id, holorouter_id, instance_id, slot, sites, status, version, mode, lease_expires_at) VALUES (1, 'L', 1, 1, 2, 's01', 2, '[]', 'ready', '9.1.1.0', 'VVF', '2099-01-01T00:00:00Z')");
  assert.throws(() => resetRouter(admin(), getRouter(2)!), /Lab 'L' is on this Holorouter/);
  assert.throws(() => resetRouter(admin(), getRouter(3)!), /The router is deploying/);
  assert.equal(getRouter(2)!.status, 'ready');
});

test('a router Holodeck has not configured yet (no lab so far) has nothing to reset', async () => {
  const { hasHolodeckConfig, routerView } = await import('../holorouters.js');
  const fresh = JSON.stringify({ ...JSON.parse(inspection), configs: [] });
  run('UPDATE holorouters SET inspection = ? WHERE id = 1', fresh);
  assert.equal(routerView(getRouter(1)!).holodeckConfigured, false);
  assert.throws(() => resetRouter(admin(), getRouter(1)!), /has not configured this router yet/);
  assert.equal(getRouter(1)!.status, 'ready');
  // With its first lab Holodeck writes the configuration; a router never checked counts as configured (the job checks).
  run('UPDATE holorouters SET inspection = ? WHERE id = 1', JSON.stringify({ ...JSON.parse(inspection), configs: [{ file: 'cfg-site-a.json', instanceId: null, holorouterStatus: 'Configured' }] }));
  assert.equal(hasHolodeckConfig(getRouter(1)!), true);
  assert.equal(hasHolodeckConfig({ ...getRouter(1)!, inspection: null }), true);
  // A lab deployed after the last check (lab jobs run no router check) counts too, also once it is removed.
  run('UPDATE holorouters SET inspection = ? WHERE id = 1', fresh);
  run("INSERT INTO labs (id, name, owner_id, config_id, holorouter_id, instance_id, slot, sites, status, version, mode, lease_expires_at) VALUES (9, 'R', 1, 1, 1, 's01', 1, '[]', 'removed', '9.1.1.0', 'VVF', '2099-01-01T00:00:00Z')");
  assert.equal(hasHolodeckConfig(getRouter(1)!), true);
  run('DELETE FROM labs WHERE id = 9');
  run('UPDATE holorouters SET inspection = ? WHERE id = 1', inspection);
});

test('the reset runs HP-ResetRouter alone on the router, holding its Holodeck lock', () => {
  const job = resetRouter(admin(), getRouter(4)!);
  const spec = jobSpec(job.id);
  assert.deepEqual(spec.steps.map((s: { command: string }) => s.command), ['HP-ResetRouter']);
  assert.equal(spec.steps[0].errorAction, 'Continue');
  assert.equal(job.holorouter_id, 4);
  assert.equal(job.exclusive, 1);
  assert.equal(getRouter(4)!.status, 'resetting');
  assert.throws(() => resetRouter(admin(), getRouter(4)!), /The router is resetting/);
  run("UPDATE jobs SET status = 'cancelled' WHERE id = ?", job.id);
  run("UPDATE holorouters SET status = 'onboarding' WHERE id = 4");
});

test('an imported router Holodeck already configured is pointed at the reset', () => {
  const configured = JSON.stringify({ ...JSON.parse(inspection), startupScript: true });
  run('UPDATE holorouters SET inspection = ? WHERE id = 4', configured);
  assert.ok(evaluate(getRouter(4)!, true).blockers.some((b) => /already configured.*Reset Holodeck/.test(b)));
});

test('after the reset the portal waits for the reboot with the old boot id, then checks the router', async () => {
  startJobLoop();
  const job = resetRouter(admin(), getRouter(1)!);
  let wait: { id: string; status: string } | undefined;
  for (let i = 0; i < 100; i++) {
    wait = get<{ id: string; status: string }>("SELECT id, status FROM jobs WHERE type = 'router-reset-wait'");
    if (wait?.status === 'succeeded' && get("SELECT 1 FROM jobs WHERE type = 'router-check'")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  stopJobLoop();
  assert.equal(get<{ status: string }>('SELECT status FROM jobs WHERE id = ?', job.id)!.status, 'succeeded');
  assert.equal(wait?.status, 'succeeded');
  const waitSpec = get<{ params: string; holorouter_id: number | null }>('SELECT params, holorouter_id FROM jobs WHERE id = ?', wait!.id)!;
  assert.equal(waitSpec.holorouter_id, null, 'the wait runs in the portal, not on the rebooting router');
  const check = get<{ id: string; holorouter_id: number }>("SELECT id, holorouter_id FROM jobs WHERE type = 'router-check'")!;
  assert.equal(check.holorouter_id, 1);
  // Until the check reports, the router is not offered for labs.
  assert.equal(getRouter(1)!.status, 'attention');
  assert.equal(getRouter(1)!.last_job_id, check.id);
});

// HP-ResetRouter (server/ps/lib.ps1) with Holodeck replaced by stubs; skipped where pwsh isn't installed.
const lib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../ps/lib.ps1');
const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;

test('HP-ResetRouter holds Holodeck\'s reboot, marks every configuration NotConfigured and reboots itself', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-reset-rt-'));
  fs.mkdirSync(path.join(runtime, 'config'));
  fs.mkdirSync(path.join(runtime, 'state'));
  for (const id of ['cfga', 'cfgb']) {
    for (const site of ['a', 'b']) {
      const state = path.join(runtime, 'state', `${id}-${site}.json`);
      fs.writeFileSync(state, '{"New-HoloDeckInstance":"done"}');
      fs.writeFileSync(path.join(runtime, 'config', `${id}-site-${site}.json`), JSON.stringify({ ConfigId: `${id}-site-${site}`, holorouterStatus: 'Configured', state }));
    }
  }
  // A `reboot` program on the PATH that only leaves a mark: if the override failed, the test sees it (and nothing reboots).
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-reset-bin-'));
  const mark = path.join(bin, 'rebooted');
  fs.writeFileSync(path.join(bin, 'reboot'), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
  const script = `
    . '${lib.replace(/'/g, "''")}'
    function Import-HoloDeckConfig { param($ConfigID, $Site) $Global:config = [pscustomobject]@{ ConfigId = $ConfigID } }
    function HP-BootId { 'boot-1' }
    function HP-ScheduleReboot { Write-Host 'SCHEDULED' }
    # Holodeck's reboot is called from module code, like Reset-HoloRouter's.
    New-Module -Name FakeHoloDeck -ScriptBlock {
      function Reset-HoloRouter { param([switch]$ResetHoloDeckState) Write-Host "RESET $($Global:config.ConfigId) $ResetHoloDeckState"; Invoke-Command -ScriptBlock { reboot } }
    } | Import-Module
    HP-ResetRouter | ConvertTo-Json -Compress
  `;
  const out = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, HP_HOLODECK_RUNTIME: runtime, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.equal(fs.existsSync(mark), false, 'the real reboot program never ran');
  assert.match(out, /RESET cfga True/);
  assert.match(out, /Reboot held until the job has finished/);
  assert.match(out, /SCHEDULED/);
  assert.match(out, /"bootId":"boot-1"/);
  for (const f of fs.readdirSync(path.join(runtime, 'config'))) {
    assert.equal(JSON.parse(fs.readFileSync(path.join(runtime, 'config', f), 'utf8')).holorouterStatus, 'NotConfigured', f);
  }
  for (const f of fs.readdirSync(path.join(runtime, 'state'))) {
    assert.equal(fs.readFileSync(path.join(runtime, 'state', f), 'utf8').trim(), '', f);
  }
});

test('HP-ResetRouter runs Holodeck 9.1.0\'s Reset-HoloRouter, which has no -ResetHoloDeckState, and still clears the state', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-reset-rt-'));
  fs.mkdirSync(path.join(runtime, 'config'));
  const state = path.join(runtime, 'state.json');
  fs.writeFileSync(state, '{"x":1}');
  fs.writeFileSync(path.join(runtime, 'config', 'old-site-a.json'), JSON.stringify({ ConfigId: 'old-site-a', holorouterStatus: 'Configured', state }));
  const script = `
    . '${lib.replace(/'/g, "''")}'
    function Import-HoloDeckConfig { param($ConfigID, $Site) $Global:config = [pscustomobject]@{ ConfigId = $ConfigID } }
    function HP-BootId { 'boot-2' }
    function HP-ScheduleReboot { Write-Host 'SCHEDULED' }
    function Reset-HoloRouter { [CmdletBinding()] param() Write-Host 'RESET 9.1.0'; reboot }
    HP-ResetRouter | ConvertTo-Json -Compress
  `;
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-reset-bin-'));
  const mark = path.join(bin, 'rebooted');
  fs.writeFileSync(path.join(bin, 'reboot'), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
  const out = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, HP_HOLODECK_RUNTIME: runtime, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.equal(fs.existsSync(mark), false, 'the real reboot program never ran');
  assert.match(out, /RESET 9\.1\.0/);
  assert.match(out, /"bootId":"boot-2"/);
  assert.equal(fs.readFileSync(state, 'utf8').trim(), '');
  assert.equal(JSON.parse(fs.readFileSync(path.join(runtime, 'config', 'old-site-a.json'), 'utf8')).holorouterStatus, 'NotConfigured');
});

test('HP-ResetRouter refuses a router without any Holodeck configuration', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-reset-rt-'));
  fs.mkdirSync(path.join(runtime, 'config'));
  const res = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `. '${lib.replace(/'/g, "''")}'; HP-ResetRouter`], {
    env: { ...process.env, HP_HOLODECK_RUNTIME: runtime },
    encoding: 'utf8',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr + res.stdout, /no Holodeck configuration on this router/);
});
