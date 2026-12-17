import fs from 'node:fs';
import path from 'node:path';
import { all } from '../db.js';
import { ACTIVE_JOB_STATUSES, jobDir, plainText, type JobStatus } from './jobs.js';

/**
 * Holodeck resumes a failed deployment from its state file, but its nested ESX host build is not resumable:
 * it names new VMs after the highest existing host and builds a full new set, leaving the partly built hosts
 * behind and the deployment out of step with the DNS records, IP plan and installer spec. The portal reads
 * where the last deployment stopped from its log and warns before a resume in that case.
 */
export type ResumeRisk = { stage: 'esx-build'; message: string };

export const ESX_BUILD_RESUME_WARNING =
  'A deployment attempt of this lab stopped while Holodeck was building the nested ESX hosts. Holodeck cannot ' +
  'resume that step: it builds a new set of hosts with the next free names and leaves the partly built ones ' +
  'behind, so the deployment is unlikely to succeed. Remove the lab and deploy it again instead.';

/** Holodeck log sources of the nested ESX host build. */
const ESX_BUILD_SOURCES = new Set(['ESXBuild']);
/** Sources Holodeck logs from inside every stage: they don't say which stage was running. */
const NEUTRAL_SOURCES = new Set(['LoadHolodeckInstance', 'SetHoloDeckConfig', 'UpdateHolodeckInstanceNode', 'Logging']);

const LINE = /^\d{2}-\d{2}-\d{4} \d{2}:\d{2}:\d{2}\s+([A-Za-z][\w-]*)\[\d+\]: \[([A-Z]+)\]/;

/**
 * The Holodeck stage a failed deployment log ended in: the source of the last ERROR line (Holodeck's own
 * "deployment failed" line carries the stage that failed), otherwise the last stage that logged anything
 * (a cancelled job). Null when the log has no Holodeck lines.
 */
export function failedStage(log: string): string | null {
  let lastError: string | null = null;
  let lastStage: string | null = null;
  for (const raw of plainText(log).split('\n')) {
    const m = LINE.exec(raw.trim());
    if (!m) continue;
    if (m[2] === 'ERROR') lastError = m[1];
    if (!NEUTRAL_SOURCES.has(m[1])) lastStage = m[1];
  }
  return lastError ?? lastStage;
}

const TAIL_BYTES = 512 * 1024;

function logTail(jobId: string): string {
  let fd: number | undefined;
  try {
    const file = path.join(jobDir(jobId), 'output.log');
    const size = fs.statSync(file).size;
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, length, size - length);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Finished deployment jobs whose log ended in the host build; a finished job's log no longer changes. */
const cache = new Map<string, boolean>();

/**
 * Why resuming this failed lab is unlikely to work, or null. Every deployment attempt of the lab counts: once one
 * stopped in the host build, a later attempt that got further was built on the wrong set of hosts.
 */
export function resumeRisk(lab: { id: number; status: string }): ResumeRisk | null {
  if (lab.status !== 'failed') return null;
  const jobs = all<{ id: string; status: JobStatus }>("SELECT id, status FROM jobs WHERE lab_id = ? AND type = 'lab-deploy'", lab.id);
  if (jobs.some((j) => ACTIVE_JOB_STATUSES.includes(j.status))) return null;
  for (const job of jobs) {
    if (!cache.has(job.id)) {
      if (cache.size > 2000) cache.clear();
      const stage = failedStage(logTail(job.id));
      cache.set(job.id, stage !== null && ESX_BUILD_SOURCES.has(stage));
    }
    if (cache.get(job.id)) return { stage: 'esx-build', message: ESX_BUILD_RESUME_WARNING };
  }
  return null;
}
