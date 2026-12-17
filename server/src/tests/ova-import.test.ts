// The OVA helpers behind router deployment to standalone ESXi hosts and the release check. They run PowerShell
// against a small generated OVA; skipped where pwsh isn't installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;
const lib = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../ps/lib.ps1');

function ova(names: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-ova-'));
  for (const n of names) fs.writeFileSync(path.join(dir, n), n.endsWith('.vmdk') ? Buffer.alloc(300_000, 7) : `<Envelope>${n}</Envelope>`);
  const file = path.join(dir, 'test.ova');
  execFileSync('tar', ['-cf', file, '-C', dir, ...names]);
  return file;
}

function ps(script: string): string {
  return execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `. '${lib}'; ${script}`], { encoding: 'utf8', stdio: 'pipe' }).trim();
}

test('the Holodeck release is read from the descriptor name inside the OVA', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const f = ova(['holorouter-9.1.1.0868.ovf', 'holorouter-9.1.1.0868.mf', 'holorouter-9.1.1.0868-disk1.vmdk']);
  assert.equal(ps(`HP-OvaHolodeckLine '${f}'`), '9.1.1');
  assert.equal(ps(`(HP-OvaMembers '${f}') -join ','`), 'holorouter-9.1.1.0868.ovf,holorouter-9.1.1.0868.mf,holorouter-9.1.1.0868-disk1.vmdk');
  assert.equal(ps(`HP-OvaHolodeckLine '${ova(['router.ovf', 'router-disk1.vmdk'])}'`), '');
});

test('a disk is streamed from the OVA with its length, counted for upload progress', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  const f = ova(['holorouter-9.1.0.0912.ovf', 'holorouter-9.1.0.0912-disk1.vmdk']);
  const out = ps(`HP-AddNfcType; $m = HP-ReadOvaMember '${f}' 'holorouter-9.1.0.0912-disk1.vmdk'; try { $c = [HpCountingStream]::new($m.Stream); $c.CopyTo([IO.Stream]::Null); "$($m.Length) $($c.Count)" } finally { $m.Reader.Dispose() }`);
  assert.equal(out, '300000 300000');
  assert.match(ps(`try { HP-ReadOvaMember '${f}' 'missing.vmdk' } catch { $_.Exception.Message }`), /'missing\.vmdk' was not found/);
});

test('job messages name a standalone ESXi target as the ESXi host, vCenter otherwise', { skip: !hasPwsh && 'pwsh not installed' }, () => {
  assert.equal(ps(`$global:DefaultVIServer = [pscustomobject]@{ ProductLine = 'embeddedEsx' }; "$(HP-TargetLabel -Capitalize)|$(HP-TargetLabel)"`), 'The ESXi host|the ESXi host');
  assert.equal(ps(`$global:DefaultVIServer = [pscustomobject]@{ ProductLine = 'vpx' }; HP-TargetLabel`), 'vCenter');
  assert.equal(ps(`$global:DefaultVIServer = $null; HP-TargetLabel -Capitalize`), 'vCenter');
});
