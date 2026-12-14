/**
 * Webtop gateway: an optional way to open a Holorouter's webtop through the portal.
 *
 *  - Each router gets its own HTTPS port on the portal (GATEWAY_BASE_PORT + slot), so every webtop is a separate
 *    browser origin: content served by one router can't script the portal or another router's desktop.
 *  - nginx asks the portal (auth_request → /api/webtop/authorize) on every request whether the signed-in user
 *    may use that router (admin, or owner of the router's current lab), and the portal answers with the webtop's
 *    Basic-auth header, which nginx adds. Users never see the webtop password; access follows lab ownership.
 *  - nginx reaches each router's webtop through a local relay (socat over the portal's host-key-pinned SSH, a child
 *    process the portal supervises), because every Holorouter ships the same webtop TLS key and plain HTTP would
 *    cross the management network.
 *  - "portal-only" additionally closes the router's own webtop ports (and nginx 80/443, which also serves
 *    webtop.vcf.lab) on its management interface. Not offered on a router that also hosts the portal.
 *
 * Everything is opt-in: with the gateway off, or a router in 'direct' mode, nothing changes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { getSecret, getSettings } from './settings.js';


export const GATEWAY_BASE_PORT = 8440;
export const GATEWAY_MAX_SLOT = 32;
const RELAY_BASE_PORT = 31000;

export type WebtopMode = 'direct' | 'portal' | 'portal-only';
export const WEBTOP_MODES: WebtopMode[] = ['direct', 'portal', 'portal-only'];

export interface GatewayRouter {
  id: number;
  name: string;
  address: string;
  slot: number;
  status: string;
  mgmt_ip?: string | null;
  webtop_mode?: string | null;
}

/** The router is also the portal's own host (a portal container running on a Holorouter). */
export function hostsPortal(router: Pick<GatewayRouter, 'address'> & { mgmt_ip?: string | null }): boolean {
  const own = Object.values(os.networkInterfaces()).flat().map((a) => a?.address).filter(Boolean);
  return own.includes(router.mgmt_ip ?? '\0') || own.includes(router.address) || ['localhost', '127.0.0.1', os.hostname()].includes(router.address);
}

/** The mode a router actually runs in: 'direct' while the gateway is off. */
export function effectiveWebtopMode(router: GatewayRouter): WebtopMode {
  const gw = getSettings().holorouters.webtopGateway;
  // Enabled but not set up (no token: a development or test host): nothing can be proxied, so direct.
  if (!gw.enabled || !gatewayInstalled()) return 'direct';
  let mode = (WEBTOP_MODES as string[]).includes(router.webtop_mode ?? '') ? (router.webtop_mode as WebtopMode) : gw.defaultMode;
  if (router.slot < 1 || router.slot > GATEWAY_MAX_SLOT) mode = 'direct';
  // Closing 80/443 on the portal's own host would take the portal down.
  if (mode === 'portal-only' && hostsPortal(router)) mode = 'portal';
  return mode;
}

export function gatewayPort(router: Pick<GatewayRouter, 'slot'>): number {
  return GATEWAY_BASE_PORT + router.slot;
}

/** The port nginx proxies to for this router: its relay. */
export function upstreamPort(router: Pick<GatewayRouter, 'slot'>): number {
  return RELAY_BASE_PORT + router.slot;
}

export function gatewayUrl(router: GatewayRouter): string {
  const host = new URL(config.publicUrl).hostname;
  return `https://${host}:${gatewayPort(router)}/`;
}

function tokenFile() {
  return path.join(config.etcDir, 'webtop-gateway.token');
}

/** Shared secret nginx sends with its authorize sub-requests; without the file the gateway is not installed. */
export function gatewayToken(): string | null {
  try {
    const t = fs.readFileSync(tokenFile(), 'utf8').trim();
    return t.length >= 32 ? t : null;
  } catch {
    return null;
  }
}

export function gatewayInstalled(): boolean {
  return gatewayToken() !== null;
}

export function tokenMatches(presented: string | undefined): boolean {
  const expected = gatewayToken();
  if (!expected || !presented) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The Basic-auth header nginx adds for the webtop (the login is the same on every router today). */
export function webtopAuthorization(): string | null {
  const password = getSecret('webtop.password');
  if (!password) return null;
  const user = getSettings().holorouters.webtopUsername;
  return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
}

// ---------------------------------------------------------------------------
// Relays and the router firewall
// ---------------------------------------------------------------------------

function relayDir() {
  return path.join(config.dataDir, 'webtop');
}

function relayEnv(router: GatewayRouter) {
  return `ADDRESS=${router.address}\nLOCAL_PORT=${upstreamPort(router)}\nSSH_DIR=${config.sshDir}\n`;
}

/** How relays run: 'process' (children of the portal, supervised here) or 'off' (tests). */
const relayMode = (): 'process' | 'off' => config.relayMode;

/**
 * One relay per router: a socat listener that forks a worker (with its own ssh) for every connection. The listener
 * leads its own process group, and stopping a relay signals that whole group, so open connections end with it:
 * signalling only the listener would leave its workers, and the desktops they carry, running.
 */
type Relay = { env: string; child: ChildProcess | null; stopped: boolean };
const children = new Map<string, Relay>();

function parseEnv(env: string): Record<string, string> {
  return Object.fromEntries(env.split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
}

function startChild(id: string, env: string) {
  const entry = children.get(id) ?? { env, child: null, stopped: false };
  entry.env = env;
  entry.stopped = false;
  children.set(id, entry);
  const e = parseEnv(env);
  const ssh = [
    'ssh', '-i', `${e.SSH_DIR}/id_ed25519`, '-o', `UserKnownHostsFile=${e.SSH_DIR}/known_hosts`, '-o', 'StrictHostKeyChecking=yes',
    '-o', 'BatchMode=yes', '-o', 'IgnoreUnknown=WarnWeakCrypto', '-o', 'WarnWeakCrypto=no', '-o', 'ControlPath=none', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30',
    '-o', 'LogLevel=ERROR', `root@${e.ADDRESS}`, 'socat', 'STDIO', 'TCP\\:127.0.0.1\\:30000',
  ].join(' ');
  // detached: the listener starts a new process group (never the portal's own), which its workers inherit.
  const child = spawn(relayCommand(), [`TCP-LISTEN:${e.LOCAL_PORT},bind=127.0.0.1,fork,reuseaddr`, `EXEC:${ssh}`], { stdio: 'ignore', detached: true });
  entry.child = child;
  child.on('exit', () => {
    if (entry.child !== child) return;
    entry.child = null;
    // Workers of a listener that died on its own would otherwise keep running, outside any later stop.
    try {
      if (child.pid) signalGroup(child.pid, 'SIGTERM');
    } catch (err) {
      console.error(`webtop relay ${id}: ending its connections failed`, err);
    }
    if (!entry.stopped) setTimeout(() => !entry.stopped && !entry.child && startChild(id, entry.env), 5000).unref();
  });
  child.on('error', (err) => console.error(`webtop relay ${id} failed to start`, err));
}

/** The relay program; tests point this at a stand-in. */
const relayCommand = () => process.env.HP_RELAY_SOCAT || 'socat';

/** Signals every process in a group; false when none is left. */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

async function groupGone(pgid: number, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (!signalGroup(pgid, 0)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !signalGroup(pgid, 0);
}

/**
 * Stops a relay and every connection it carries; resolves once all of its processes have exited (SIGKILL after
 * a grace period) and throws if any survive, so callers never report sessions ended when they weren't.
 */
async function stopChild(id: string) {
  const entry = children.get(id);
  if (!entry) return;
  entry.stopped = true;
  children.delete(id);
  const pgid = entry.child?.pid;
  if (!pgid) return;
  signalGroup(pgid, 'SIGTERM');
  if (await groupGone(pgid, 3000)) return;
  signalGroup(pgid, 'SIGKILL');
  if (!(await groupGone(pgid, 2000))) throw new Error(`webtop relay ${id}: processes still running after SIGKILL`);
}

/** Starts, restarts or stops one relay. */
async function relay(id: string, action: 'start' | 'restart' | 'stop', env?: string) {
  if (relayMode() !== 'process') return;
  if (action === 'stop') return stopChild(id);
  if (action === 'restart') await stopChild(id);
  if (!children.get(id)?.child) startChild(id, env ?? fs.readFileSync(path.join(relayDir(), `${id}.env`), 'utf8'));
}

/**
 * Makes the relays match the routers' modes: one per router that uses the gateway, none otherwise.
 * Idempotent; called at start-up, by the health loop and when a mode, address or lab owner changes.
 */
export async function syncRelays(routers: GatewayRouter[]) {
  const dir = relayDir();
  const wanted = new Map<string, string>();
  for (const r of routers) {
    if (['ready', 'attention', 'offline'].includes(r.status) && effectiveWebtopMode(r) !== 'direct') wanted.set(String(r.id), relayEnv(r));
  }
  if (!wanted.size && !fs.existsSync(dir)) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const present = fs.readdirSync(dir).filter((f) => f.endsWith('.env')).map((f) => f.slice(0, -4));
  for (const id of present) {
    if (wanted.has(id)) continue;
    await relay(id, 'stop').catch((err) => console.error(`stopping webtop relay ${id} failed`, err));
    fs.rmSync(path.join(dir, `${id}.env`), { force: true });
  }
  for (const [id, env] of wanted) {
    const file = path.join(dir, `${id}.env`);
    const changed = (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '') !== env;
    if (changed) fs.writeFileSync(file, env, { mode: 0o600 });
    await relay(id, changed ? 'restart' : 'start', env).catch((err) => console.error(`starting webtop relay ${id} failed`, err));
  }
}

/**
 * Ends every open webtop connection on a router (ownership changed, lab removed) by restarting its relay.
 * Returns false when that couldn't be confirmed; the caller reports it.
 */
export async function dropWebtopSessions(router: GatewayRouter): Promise<boolean> {
  if (effectiveWebtopMode(router) === 'direct') return true;
  try {
    await relay(String(router.id), 'restart');
    return true;
  } catch (err) {
    console.error(`ending webtop sessions on router ${router.id} failed`, err);
    return false;
  }
}

// Relays lead their own process groups, so they don't go down with the portal by themselves.
process.on('exit', () => {
  for (const { child } of children.values()) {
    try {
      if (child?.pid) process.kill(-child.pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
});

/** Stops every relay (tests, shutdown). */
export async function stopAllRelays() {
  for (const id of [...children.keys()]) await stopChild(id).catch((err) => console.error(`stopping webtop relay ${id} failed`, err));
}

const FW_SPEC = '-i eth0 -p tcp -m multiport --dports 80,443,30000,30001 -m comment --comment holodeck-portal-webtop -j DROP';

/**
 * Shell command for a router that opens or closes its webtop to the management network. Uses the raw table so
 * the rule applies before Kubernetes' NodePort translation. Removing it restores Holodeck's own behaviour.
 */
export function firewallCommand(close: boolean): string {
  return close
    ? `iptables -t raw -C PREROUTING ${FW_SPEC} 2>/dev/null || iptables -t raw -I PREROUTING 1 ${FW_SPEC}; echo closed`
    : `while iptables -t raw -D PREROUTING ${FW_SPEC} 2>/dev/null; do :; done; echo open`;
}
