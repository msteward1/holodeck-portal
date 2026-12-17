/**
 * Resuming a failed deployment: Holodeck can't resume its nested ESX host build, so the portal reads where the
 * deployment stopped and asks for confirmation before resuming in that case.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-resume-'));
process.env.HP_DATA_DIR = path.join(tmp, 'data');
process.env.HP_ETC_DIR = path.join(tmp, 'etc');
process.env.HP_HOLODECK_ROOT = path.join(tmp, 'holo');
process.env.HP_SYSTEMD_RUN = '0';
process.env.HP_LOG_LEVEL = 'silent';
fs.mkdirSync(process.env.HP_ETC_DIR, { recursive: true });

const { run, get } = await import('../db.js');
const { jobDir, stopJobLoop } = await import('../holodeck/jobs.js');
const { failedStage, resumeRisk, ESX_BUILD_RESUME_WARNING } = await import('../holodeck/resume.js');
const { retryDeploy, labView } = await import('../labs.js');

// Holodeck's log lines as the job log holds them: colour codes and CRLF.
const line = (time: string, source: string, level: string, msg: string) =>
  `\x1b[39;49m\x1b[97m15-12-2026 ${time}  ${source}[4242]: [${level}] ${msg}\r\n`;

const esxBuildFailure = [
  line('10:05:38', 'LoadHolodeckInstance', 'SUCCESS', 'HoloDeck Instance loaded: s01'),
  line('10:06:04', 'ESXBuild', 'INFO', 'Reconfiguring s01-esx-02a'),
  line('10:06:23', 'ESXBuild', 'INFO', "Found 'Network adapter 1' on s01-esx-02a"),
  line('10:06:54', 'ESXBuild', 'ERROR', 'Set-NetworkAdapter: Unable to write VMX file: /vmfs/volumes/example/s01-esx-02a/s01-esx-02a.vmx.'),
  line('10:06:54', 'ESXBuild', 'ERROR', 'HoloDeck deployment failed. Complete error diagnostics saved to: /holodeck-runtime/logs/errors.log'),
  '\x1b[91mJob failed: Failed to deploy HoloDeck\r\n',
].join('');

const installerFailure = [
  line('11:00:00', 'ESXBuild', 'INFO', 'All the VM Build Jobs are completed!'),
  line('11:10:00', 'CustomIso', 'INFO', 'Building ISO'),
  line('11:20:00', 'VCFInstaller', 'INFO', 'Deploying VCF Installer'),
  line('11:40:00', 'SddcMgmtDomain', 'ERROR', 'Validation failed'),
  line('11:40:01', 'SddcMgmtDomain', 'ERROR', 'HoloDeck deployment failed.'),
].join('');

// Cancelled while the hosts were being built: no ERROR line, and the last line comes from a helper every stage uses.
const cancelledInBuild = [
  line('12:00:00', 'ESXBuild', 'INFO', 'Adding a new cache disk of 90GB on s01-esx-03a'),
  line('12:00:02', 'LoadHolodeckInstance', 'SUCCESS', 'HoloDeck Instance loaded: s01'),
].join('');

test('the failed stage is the source of the last Holodeck ERROR line', () => {
  assert.equal(failedStage(esxBuildFailure), 'ESXBuild');
  assert.equal(failedStage(installerFailure), 'SddcMgmtDomain');
});

test('without an ERROR line the last stage that logged counts, ignoring helpers every stage uses', () => {
  assert.equal(failedStage(cancelledInBuild), 'ESXBuild');
  assert.equal(failedStage('PS> HP-SyncConfig\nJob failed: no Holodeck output\n'), null);
});

run("INSERT INTO users (id, username, role, first_name, last_name) VALUES (1, 'admin', 'admin', 'A', 'D')");
run("INSERT INTO configs (id, config_id, name, entitle_all, holodeck_version) VALUES (1, 'cfg', 'Cfg', 1, '9.1.1.0')");

let n = 0;
function failedLab(log: string, opts: { jobStatus?: string } = {}) {
  const id = ++n;
  run(
    `INSERT INTO labs (id, name, owner_id, config_id, instance_id, slot, sites, status, version, mode, lease_expires_at, options)
     VALUES (?, ?, 1, 1, ?, ?, '[{"site":"a","cidr":"10.0.0.0/20","vlanStart":100}]', 'failed', '9.1.1.0', 'VVF', '2099-01-01T00:00:00Z', '{"version":"9.1.1.0"}')`,
    id, `L${id}`, `s0${id}`, id,
  );
  const jobId = randomUUID();
  run(
    "INSERT INTO jobs (id, type, lab_id, user_id, status, params, created_at) VALUES (?, 'lab-deploy', ?, 1, ?, '{}', '2026-01-01T00:00:00Z')",
    jobId, id, opts.jobStatus ?? 'failed',
  );
  fs.mkdirSync(jobDir(jobId), { recursive: true });
  fs.writeFileSync(path.join(jobDir(jobId), 'output.log'), log);
  const refreshId = randomUUID();
  // A later job of another kind (a status refresh) must not hide where the deployment stopped.
  run("INSERT INTO jobs (id, type, lab_id, user_id, status, params, created_at) VALUES (?, 'lab-refresh', ?, 1, 'succeeded', '{}', '2026-01-02T00:00:00Z')", refreshId, id);
  run('UPDATE labs SET last_job_id = ? WHERE id = ?', refreshId, id);
  return id;
}
const lab = (id: number) => get<import('../labs.js').LabRow>('SELECT * FROM labs WHERE id = ?', id)!;
const admin = () => get<import('../labs.js').UserRow>('SELECT * FROM users WHERE id = 1')!;

test('a deployment that failed in the ESX host build carries the resume warning', () => {
  const id = failedLab(esxBuildFailure);
  assert.deepEqual(resumeRisk(lab(id)), { stage: 'esx-build', message: ESX_BUILD_RESUME_WARNING });
  assert.equal((labView(lab(id)) as { resumeRisk: unknown }).resumeRisk !== null, true);
});

test('a deployment that failed later resumes as before', () => {
  const id = failedLab(installerFailure);
  assert.equal(resumeRisk(lab(id)), null);
  assert.equal((labView(lab(id)) as { resumeRisk: unknown }).resumeRisk, null);
});

test('only failed labs whose deployment job has finished are checked', () => {
  const running = failedLab(esxBuildFailure, { jobStatus: 'running' });
  assert.equal(resumeRisk(lab(running)), null);
  const done = failedLab(esxBuildFailure);
  run("UPDATE labs SET status = 'ready' WHERE id = ?", done);
  assert.equal(resumeRisk(lab(done)), null);
});

test('a later attempt that got past the host build keeps the warning', () => {
  const id = failedLab(esxBuildFailure);
  run(
    "INSERT INTO jobs (id, type, lab_id, user_id, status, params, created_at) VALUES (?, 'lab-deploy', ?, 1, 'cancelled', '{}', '2026-01-03T00:00:00Z')",
    'b7a3c0de-0000-4000-8000-000000000001', id,
  );
  fs.mkdirSync(jobDir('b7a3c0de-0000-4000-8000-000000000001'), { recursive: true });
  fs.writeFileSync(path.join(jobDir('b7a3c0de-0000-4000-8000-000000000001'), 'output.log'), installerFailure);
  assert.equal(resumeRisk(lab(id))?.stage, 'esx-build');
});

test('resuming after a failed host build needs explicit confirmation', () => {
  const id = failedLab(esxBuildFailure);
  assert.throws(
    () => retryDeploy(admin(), lab(id)),
    (e: Error & { status?: number }) => e.status === 409 && e.message.includes('cannot resume') && /confirm the warning/.test(e.message),
  );
  // Confirmed: the warning no longer stops it (whatever happens next is the normal retry path).
  try {
    retryDeploy(admin(), lab(id), undefined, { confirmRisk: true });
  } catch (e) {
    assert.doesNotMatch((e as Error).message, /cannot resume/);
  }
});

test('other failures resume without a confirmation', () => {
  const id = failedLab(installerFailure);
  try {
    retryDeploy(admin(), lab(id));
  } catch (e) {
    assert.doesNotMatch((e as Error).message, /cannot resume/);
  }
});

test.after(() => stopJobLoop());
