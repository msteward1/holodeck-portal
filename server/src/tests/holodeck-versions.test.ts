/**
 * Holodeck releases: a configuration belongs to the release it was created with, only routers running that release
 * deploy it, and the VCF versions offered come from the routers' own bom.json.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-versions-'));
process.env.HP_DATA_DIR = path.join(tmp, 'data');
process.env.HP_ETC_DIR = path.join(tmp, 'etc');
process.env.HP_HOLODECK_ROOT = path.join(tmp, 'holo');
process.env.HP_SYSTEMD_RUN = '0';
process.env.HP_LOG_LEVEL = 'silent';
fs.mkdirSync(process.env.HP_ETC_DIR, { recursive: true });

const { run, get } = await import('../db.js');
const { deployPreflight, getConfig, versionAvailability } = await import('../labs.js');
const { holodeckLine, knownVersions, pickRouter, routerHoloDeckVersions, routerServesConfig, workbenchRouter, getRouter } = await import('../holorouters.js');
const { updateSettings, getSettings } = await import('../settings.js');
const { portGroupName } = await import('../holodeck/files.js');
const { stopJobLoop } = await import('../holodeck/jobs.js');

const ready = (...versions: string[]) =>
  JSON.stringify({ checkedAt: 'now', versions: versions.map((version) => ({ version, status: 'ready', esx: { name: 'e', size: 1 }, installer: { name: 'i', size: 1 } })) });

run("INSERT INTO users (id, username, role, first_name, last_name) VALUES (1, 'admin', 'admin', 'A', 'D'), (2, 'u', 'user', 'U', 'S')");
run(
  `INSERT INTO configs (id, config_id, name, entitle_all, holodeck_version) VALUES
   (1, 'old', 'Old', 1, '9.1.0.20'), (2, 'new', 'New', 1, '9.1.1.0'), (3, 'any', 'Any', 1, NULL)`,
);
run(
  `INSERT INTO holorouters (id, name, address, mgmt_ip, slot, origin, status, inspection, holodeck_version, staging) VALUES
   (1, 'r910', '192.0.2.1', '192.0.2.1', 1, 'imported', 'ready', '{}', '9.1.0.20', ?),
   (2, 'r911', '192.0.2.2', '192.0.2.2', 2, 'imported', 'ready', '{}', '9.1.1.0', ?)`,
  ready('9.0.2.0', '9.1.0.0'),
  ready('9.0.2.0', '9.1.0.0', '9.1.1.0'),
);
updateSettings('capacity', { ...getSettings().capacity, maxActiveLabs: 5, defaultUserQuota: 5 });
const user = () => get<import('../labs.js').UserRow>('SELECT * FROM users WHERE id = 2')!;

test('a Holodeck release is the first three parts of its version', () => {
  assert.equal(holodeckLine('9.1.0.20'), '9.1.0');
  assert.equal(holodeckLine('9.1.1.00'), '9.1.1');
  assert.equal(holodeckLine('9.1.1.0'), '9.1.1');
  assert.equal(holodeckLine(null), null);
});

test('a configuration is deployed only by routers running the Holodeck release it was created with', () => {
  assert.equal(routerServesConfig(getRouter(1)!, 1), true);
  assert.equal(routerServesConfig(getRouter(2)!, 1), false);
  assert.equal(routerServesConfig(getRouter(2)!, 2), true);
  assert.equal(routerServesConfig(getRouter(1)!, 2), false);
  // Unknown release (older data): any router.
  assert.equal(routerServesConfig(getRouter(1)!, 3), true);
  assert.equal(pickRouter(user(), undefined, undefined, 1)?.id, 1);
  assert.equal(pickRouter(user(), undefined, undefined, 2)?.id, 2);
});

test('the deploy check names the release mismatch', () => {
  const problems = deployPreflight(user(), getConfig(1), undefined, undefined, 2);
  assert.ok(problems.some((p) => /runs Holodeck 9\.1\.1; Old was created with Holodeck 9\.1\.0/.test(p)), problems.join(' | '));
});

test('configuration work runs on a router with the configuration\'s release', () => {
  assert.equal(workbenchRouter('9.1.1.0').id, 2);
  assert.equal(workbenchRouter('9.1.0.20').id, 1);
  assert.throws(() => workbenchRouter('9.0.2.0'), /No available Holorouter runs Holodeck 9\.0\.2/);
  assert.deepEqual(routerHoloDeckVersions(), ['9.1.1.0', '9.1.0.20']);
});

test('VCF versions come from the routers\' bom.json, per configuration release', () => {
  assert.deepEqual(knownVersions(), ['9.0.2.0', '9.1.0.0', '9.1.1.0']);
  assert.deepEqual(knownVersions('9.1.0.20'), ['9.0.2.0', '9.1.0.0']);
  assert.deepEqual(knownVersions('9.1.1.0'), ['9.0.2.0', '9.1.0.0', '9.1.1.0']);
  assert.deepEqual(versionAvailability(user(), undefined, 2), { '9.0.2.0': true, '9.1.0.0': true, '9.1.1.0': true });
  assert.equal(versionAvailability(user(), undefined, 1)['9.1.1.0'], undefined);
});

test('port groups read from either config format', () => {
  assert.equal(portGroupName('TrunkA1'), 'TrunkA1');
  assert.equal(portGroupName({ PortGroupName: 'TrunkA1', VirtualSwitch: 'vSwitch1', SwitchType: 'VSS', MoRef: 'network-1' }), 'TrunkA1');
  assert.equal(portGroupName({ PortGroupName: null, VirtualSwitch: null, SwitchType: null, MoRef: null }), null);
  assert.equal(portGroupName(null), null);
  stopJobLoop();
});

test('a router can only take a profile whose configuration matches its Holodeck release', async () => {
  const { profileVersionMismatch, evaluate } = await import('../holorouters.js');
  run("INSERT INTO capacity_profiles (id, name, config_id, datacenter, cluster, datastore, mgmt_network, trunk_a, trunk_b) VALUES (1, 'P910', 1, 'DC', '', 'DS1', 'Mgmt', 'TrunkA1', 'TrunkB1'), (2, 'P911', 2, 'DC', '', 'DS1', 'Mgmt', 'TrunkA1', 'TrunkB1')");
  const r911 = getRouter(2)!;
  assert.match(profileVersionMismatch(r911, { name: 'P910', config_id: 1 }) ?? '', /r911 runs Holodeck 9\.1\.1, but profile P910 uses configuration Old, which was created with Holodeck 9\.1\.0/);
  assert.equal(profileVersionMismatch(r911, { name: 'P911', config_id: 2 }), null);
  run("UPDATE holorouters SET profile_id = 1, inspection = '{\"holodeckVersion\":\"9.1.1.0\"}' WHERE id = 2");
  assert.ok(evaluate(getRouter(2)!).warnings.some((w) => /profile P910/.test(w)));
  run("UPDATE holorouters SET profile_id = NULL, inspection = '{}' WHERE id = 2");
});

test('standalone ESXi targets get a cluster name only on Holodeck 9.1.1 and later', async () => {
  const { standaloneClusterName } = await import('../labs.js');
  const { putConfigFile, getConfigFile } = await import('../holodeck/configstore.js');
  putConfigFile('new', 'a', { ...(getConfigFile('new', 'a') ?? {}), Target: { hostname: 'esx1.example.test', targetHostApiType: 'HostAgent' } });
  putConfigFile('old', 'a', { ...(getConfigFile('old', 'a') ?? {}), Target: { hostname: 'esx1.example.test', targetHostApiType: 'HostAgent' } });
  assert.equal(standaloneClusterName({ config_id: 'new' }, getRouter(2)!), 'esx1.example.test');
  assert.equal(standaloneClusterName({ config_id: 'old' }, getRouter(1)!), null, '9.1.0 needs none');
  const { syncSteps } = await import('../labs.js');
  assert.equal(syncSteps({ config_id: 'new' }, getRouter(2)!)[0].params?.StandaloneCluster, 'esx1.example.test');
  putConfigFile('new', 'a', { ...(getConfigFile('new', 'a') ?? {}), Target: { hostname: 'vc.example.test', targetHostApiType: 'VirtualCenter', cluster: 'C1' } });
  assert.equal(standaloneClusterName({ config_id: 'new' }, getRouter(2)!), null, 'vCenter targets keep their own cluster');
  // A resume skips Holodeck's precheck, which records the lab's VCF version on the router: the sync sets it.
  const resume = syncSteps({ config_id: 'new' }, getRouter(2)!, { resume: { site: 'a', version: '9.1.1.0' } })[0].params;
  assert.equal(resume?.DeployVersion, '9.1.1.0');
  assert.equal(resume?.DeploySite, 'a');
  assert.equal(resume?.Resume, true);
  assert.equal(syncSteps({ config_id: 'new' }, getRouter(2)!)[0].params?.DeployVersion, undefined);
});

test('a profile\'s lab VM folder reaches Holodeck as vm_folder_name (vCenter targets only)', async () => {
  const { holodeckEnv } = await import('../labs.js');
  const { putConfigFile, getConfigFile } = await import('../holodeck/configstore.js');
  run("UPDATE capacity_profiles SET lab_folder = 'Labs/Holodeck' WHERE id = 2");
  run('UPDATE holorouters SET profile_id = 2 WHERE id = 2');
  putConfigFile('new', 'a', { ...(getConfigFile('new', 'a') ?? {}), Target: { hostname: 'vc.example.test', targetHostApiType: 'VirtualCenter', cluster: 'C1' } });
  const lab = { holorouter_id: 2 };
  assert.equal(holodeckEnv(getConfig(2)!, lab).vm_folder_name, 'Labs/Holodeck');
  run("UPDATE capacity_profiles SET lab_folder = '' WHERE id = 2");
  assert.equal(holodeckEnv(getConfig(2)!, lab).vm_folder_name, undefined, 'blank: the datacenter root');
  run("UPDATE capacity_profiles SET lab_folder = 'Labs/Holodeck' WHERE id = 2");
  putConfigFile('new', 'a', { ...(getConfigFile('new', 'a') ?? {}), Target: { hostname: 'esx1.example.test', targetHostApiType: 'HostAgent' } });
  assert.equal(holodeckEnv(getConfig(2)!, lab).vm_folder_name, undefined, 'a standalone host has no folders');
  run('UPDATE holorouters SET profile_id = NULL WHERE id = 2');
});
