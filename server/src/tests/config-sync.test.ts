// HP-SyncConfig (server/ps/lib.ps1) runs on a Holorouter before every job. These tests run the real function in
// PowerShell against a temporary Holodeck runtime folder; they are skipped where pwsh isn't installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../ps/lib.ps1');
const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;

/** The portal's master copy: no router fields, and placement empty (as for a config created in the portal). */
const portalCopy = {
  ConfigID: 'cfg1-site-a',
  target: { hostname: 'esx.example.test', username: 'root', targetHostApiType: null, datacenter: null, cluster: null, resourcePool: null, 'datastore-a': null, 'datastore-b': null, 'networkPortGroup-a': null, 'networkPortGroup-b': null, isDeprecatedCPU: null },
};

/** What the router's file looks like after a first deployment's prechecks ran there. */
const afterFirstDeploy = {
  ...portalCopy,
  InstanceId: 's06',
  'isPreCheckCompleted-a': 'true',
  holorouterStatus: 'Configured',
  target: { ...portalCopy.target, targetHostApiType: 'HostAgent', datacenter: 'ha-datacenter', 'datastore-a': 'DS1', 'networkPortGroup-a': 'TrunkA1' },
};

function sync(runtime: string, rerun: boolean, copy: object = portalCopy) {
  const files = Buffer.from(JSON.stringify(copy)).toString('base64');
  const script = `. '${lib.replace(/'/g, "''")}'; HP-SyncConfig -ConfigID cfg1 -Files @{ a = '${files}' }${rerun ? ' -NewDeployment' : ''} | Out-Null`;
  execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, HP_HOLODECK_RUNTIME: runtime }, stdio: 'pipe' });
  return JSON.parse(fs.readFileSync(path.join(runtime, 'config', 'cfg1-site-a.json'), 'utf8'));
}

function runtimeWith(existing: object | null) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-sync-'));
  fs.mkdirSync(path.join(runtime, 'config'));
  if (existing) fs.writeFileSync(path.join(runtime, 'config', 'cfg1-site-a.json'), JSON.stringify(existing));
  return runtime;
}

test('a new deployment on the same router reruns the prechecks (a redeploy used to skip them with an empty placement)', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const runtime = runtimeWith(afterFirstDeploy);
  const c = sync(runtime, true);
  assert.equal(c['isPreCheckCompleted-a'], null, 'precheck flag cleared, so Holodeck runs its prechecks');
  // Never an empty placement with the flag set: the router's own values stay until the prechecks replace them.
  assert.equal(c.target['datastore-a'], 'DS1');
  assert.equal(c.target['networkPortGroup-a'], 'TrunkA1');
  assert.equal(c.InstanceId, 's06');
});

test('other jobs keep the router\'s precheck result together with the placement it chose', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const runtime = runtimeWith(afterFirstDeploy);
  const c = sync(runtime, false);
  assert.equal(c['isPreCheckCompleted-a'], 'true');
  assert.equal(c.target['datastore-a'], 'DS1');
  assert.equal(c.target['networkPortGroup-a'], 'TrunkA1');
  assert.equal(c.target.datacenter, 'ha-datacenter');
  assert.equal(c.target.targetHostApiType, 'HostAgent');
  // Everything else comes from the portal's copy.
  assert.equal(c.target.hostname, 'esx.example.test');
});

test('a router without its own file gets the portal\'s copy with prechecks pending', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const runtime = runtimeWith(null);
  const c = sync(runtime, false);
  assert.equal(c['isPreCheckCompleted-a'], null);
  assert.equal(c.target['datastore-a'], null);
  assert.equal(c.holorouterStatus, 'NotConfigured');
});

// Holodeck sets these from New-HoloDeckInstance's switches and never clears them, so a VCF management-domain
// deployment could run as provision-only because an earlier lab of the same config had used -ProvisionOnly and -VVF.
const sddc = (flags: Record<string, unknown>) => ({
  'Site-A': { isVVF: false, isProvisionOnly: false, isNsxEdgeClusterMgmtDomain: false, enabled: 'true', ...flags },
  'Site-B': { isVVF: false, isProvisionOnly: false },
});
const staleCopy = { ...portalCopy, 'holodeck-sddc': sddc({ isVVF: 'true', isProvisionOnly: 'true' }) };
const routerAfterVvfLab = { ...afterFirstDeploy, 'holodeck-sddc': sddc({ isVVF: 'true', isProvisionOnly: 'true', isManagementOnly: 'true' }) };

test('a new deployment starts every Holodeck deployment flag from false', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const c = sync(runtimeWith(routerAfterVvfLab), true, staleCopy);
  const a = c['holodeck-sddc']['Site-A'];
  for (const k of ['isVVF', 'isProvisionOnly', 'isManagementOnly', 'isNsxEdgeClusterMgmtDomain', 'isVcfAutomationDeployment', 'isSupervisorMgmtDomainDeployment']) {
    assert.equal(a[k], false, k);
  }
  assert.equal(c['holodeck-sddc']['Site-B'].isProvisionOnly, false);
  assert.equal(a.enabled, 'true', 'other holodeck-sddc settings are left alone');
});

test('other jobs see the flags of the lab this router deployed, not the portal copy\'s', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const mgmtLab = { ...afterFirstDeploy, 'holodeck-sddc': sddc({ isManagementOnly: 'true' }) };
  const a = sync(runtimeWith(mgmtLab), false, staleCopy)['holodeck-sddc']['Site-A'];
  assert.equal(a.isManagementOnly, 'true');
  assert.equal(a.isVVF, false);
  assert.equal(a.isProvisionOnly, false);
});

// An earlier offline lab leaves depotType "offline" and the depot address behind; Holodeck's online path never writes
// "online", so a VCF 9.1 online deployment could use the offline depot and never ask for the activation code.
const installer = (depotType: string, host: string) => ({
  depotType,
  onlineDepotDetails: { depotProxyEnabled: host ? 'true' : false, depotProxyDetails: { protocol: 'HTTPS', ProxyAddress: host, ProxyPort: '3128', isAuthenticated: false, authDetails: { username: '', password: '' } } },
  offlineDepotDetails: { hostname: host, port: host ? '443' : '', username: '', password: '', protocol: host ? 'https' : '' },
  ip0: '10.1.0.5',
});
const withInstaller = (base: object, depotType: string, host: string) => ({
  ...base,
  'holodeck-sddc': { 'Site-A': { isVVF: false, 'vcf-installer': installer(depotType, host) }, 'Site-B': { isVVF: false } },
});

test('a new deployment starts the VCF Installer depot settings from the template defaults', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const stale = withInstaller(portalCopy, 'offline', 'depot.example.test');
  const v = sync(runtimeWith(withInstaller(afterFirstDeploy, 'offline', 'depot.example.test')), true, stale)['holodeck-sddc']['Site-A']['vcf-installer'];
  assert.equal(v.depotType, 'online');
  assert.equal(v.offlineDepotDetails.hostname, '');
  assert.equal(v.onlineDepotDetails.depotProxyEnabled, false);
  assert.equal(v.onlineDepotDetails.depotProxyDetails.ProxyAddress, '');
  assert.equal(v.ip0, '10.1.0.5', 'the rest of the section is untouched');
});

test('other jobs keep the depot settings of the lab their router deployed', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const stale = withInstaller(portalCopy, 'offline', 'depot.example.test');
  const v = sync(runtimeWith(withInstaller(afterFirstDeploy, 'online', '')), false, stale)['holodeck-sddc']['Site-A']['vcf-installer'];
  assert.equal(v.depotType, 'online');
  assert.equal(v.offlineDepotDetails.hostname, '');
});
