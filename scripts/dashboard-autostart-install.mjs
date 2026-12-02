#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { dashboardDropIn, dashboardServiceSource, dashboardUnit, normalizeAllowedHost, parseDashboardUnit, systemdEscapePath } from './install-shared.mjs';

function parseArgs(argv) {
  const out = { root: process.cwd(), listen: null, host: null, port: 4174, allowedHosts: null, tailscaleBin: 'tailscale', systemctlBin: 'systemctl', confirmInstall: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') out.root = path.resolve(argv[++i]);
    else if (arg === '--listen') out.listen = argv[++i];
    else if (arg === '--host') out.host = argv[++i];
    else if (arg === '--port') out.port = Number(argv[++i]);
    else if (arg === '--allowed-host') (out.allowedHosts ??= []).push(argv[++i]);
    else if (arg === '--tailscale-bin') out.tailscaleBin = argv[++i];
    else if (arg === '--systemctl-bin') out.systemctlBin = argv[++i];
    else if (arg === '--confirm-install') out.confirmInstall = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (out.listen !== null && !['localhost', 'tailscale'].includes(out.listen)) throw new Error('--listen must be localhost or tailscale.');
  if (out.host && out.listen === 'tailscale') throw new Error('--host cannot be combined with --listen tailscale.');
  if (out.host && !['127.0.0.1', '::1', 'localhost'].includes(out.host)) throw new Error('--host only accepts a loopback address; use --listen tailscale for Tailnet access.');
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) throw new Error('--port must be an integer from 1 to 65535.');
  if (out.allowedHosts) out.allowedHosts = out.allowedHosts.map((value) => normalizeAllowedHost(value, out.port));
  return out;
}

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// The machine's MagicDNS names (full name and short name), so the dashboard
// answers http://myhost.tailnet.ts.net:4174/ and http://myhost:4174/ as well as
// its address. Discovery failing is not fatal: the address still works.
async function tailscaleNames(tailscaleBin) {
  const result = await run(tailscaleBin, ['status', '--json']);
  if (result.code !== 0) return { names: [], error: (result.stderr || result.stdout).trim() || `exit ${result.code}` };
  let self;
  try { self = JSON.parse(result.stdout)?.Self; } catch (error) { return { names: [], error: `unreadable tailscale status: ${error.message}` }; }
  const names = new Set();
  const dnsName = String(self?.DNSName ?? '').toLowerCase().replace(/\.$/, '');
  if (dnsName) { names.add(dnsName); names.add(dnsName.split('.')[0]); }
  const hostName = String(self?.HostName ?? '').toLowerCase();
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostName)) names.add(hostName);
  const valid = [...names].filter((name) => { try { normalizeAllowedHost(name, 1); return true; } catch { return false; } });
  return valid.length ? { names: valid } : { names: [], error: 'tailscale status reported no DNS name' };
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('Usage: loop-engineering-dashboard-autostart-install --root <workspace> [--listen localhost|tailscale] [--port 4174] [--allowed-host name[:port]]... [--tailscale-bin tailscale] [--confirm-install] [--force] [--json]\nWithout --listen or --allowed-host, the settings of the existing dashboard unit for this workspace are kept (default: localhost, no extra hosts).');
  process.exit(0);
}

const packageRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = path.join(packageRoot, 'bin', 'loop-engineering.mjs');
const userSystemdDir = path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), 'systemd', 'user');
const gatewayUnits = ['openclaw-gateway.service', 'hermes-gateway.service'];
const servicePath = path.join(userSystemdDir, dashboardUnit);
// There is one dashboard unit per user. Never silently repoint another
// workspace's dashboard at this one.
const existingService = await readFile(servicePath, 'utf8').catch(() => null);
// Units written before '$' and '%' were escaped as '$$'/'%%' used \x24/\x25.
const legacyEscapedRoot = [...Buffer.from(String(args.root))]
  .map((byte) => /[A-Za-z0-9/_.:-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`)
  .join('');
const servesThisRoot = (text) => text.includes(` --root ${systemdEscapePath(args.root)} `) || text.includes(` --root ${legacyEscapedRoot} `);
const existing = existingService !== null && servesThisRoot(existingService) ? parseDashboardUnit(existingService) : null;
// Without --listen, keep the mode of this workspace's existing dashboard (the
// OpenClaw and Hermes installers share it), else local-only.
const listen = args.listen ?? existing?.listen ?? 'localhost';
const host = listen === 'localhost' ? (args.host || '127.0.0.1') : await (async () => {
  const result = await run(args.tailscaleBin, ['ip', '-4']);
  if (result.code !== 0) throw new Error(`Cannot resolve Tailscale IPv4 address: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
  const addresses = result.stdout.split(/\s+/).filter(Boolean);
  if (addresses.length !== 1 || !/^100\.(?:\d{1,3}\.){2}\d{1,3}$/.test(addresses[0])) throw new Error(`Expected exactly one Tailscale IPv4 address, received: ${addresses.join(', ') || 'none'}`);
  return addresses[0];
})();
// A non-loopback dashboard answers only Host headers it is told about: its
// address, its MagicDNS names when they can be discovered, and --allowed-host.
const discovery = listen === 'tailscale' ? await tailscaleNames(args.tailscaleBin) : { names: [] };
const autoAllowedHosts = listen === 'tailscale' ? [`${host}:${args.port}`, ...discovery.names.map((name) => `${name}:${args.port}`)] : [];
const hint = discovery.error
  ? `Could not discover this machine's Tailscale DNS name (${discovery.error}); the dashboard answers only http://${host}:${args.port}/. To reach it by name, rerun with --allowed-host <name>:${args.port}.`
  : null;
// Without --allowed-host, keep the hosts an operator added to this
// workspace's existing unit (everything but its own address and names).
const previousAuto = new Set(existing?.host ? [`${existing.host}:${existing.port}`] : []);
const allowedHosts = args.allowedHosts ?? (existing?.allowedHosts ?? []).filter((value) => !previousAuto.has(value) && !autoAllowedHosts.includes(value));
const effectiveAllowedHosts = [...new Set([...autoAllowedHosts, ...allowedHosts])];
const service = dashboardServiceSource({ execPath: process.execPath, cli, root: args.root, host, port: args.port, allowNonLoopback: listen === 'tailscale', allowedHosts: effectiveAllowedHosts });
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const conflict = existingService !== null && existingService !== service && !servesThisRoot(existingService);
const conflictRoot = conflict ? parseDashboardUnit(existingService)?.root : null;
const report = {
  status: args.confirmInstall ? 'installed' : 'plan_only',
  listen,
  ...(existing?.listen && existing.listen !== listen ? { previousListen: existing.listen } : {}),
  host,
  root: args.root,
  dashboard: `http://${host}:${args.port}/`,
  allowedHosts,
  autoAllowedHosts,
  ...(hint ? { hint } : {}),
  readOnly: true,
  conflict: conflict ? `dashboard service already serves another workspace${conflictRoot ? ` (${conflictRoot})` : ''}` : null,
  service: servicePath,
  serviceSha256: sha256(service),
  dropInSha256: sha256(dashboardDropIn),
  gatewayDropIns: gatewayUnits.map((unit) => path.join(userSystemdDir, `${unit}.d`, 'loop-engineering-dashboard.conf')),
  writesEnabled: args.confirmInstall
};

if (args.confirmInstall) {
  if (conflict && !args.force) throw new Error(`Refusing to overwrite ${servicePath}: it serves another workspace. Use --force after review.`);
  await mkdir(userSystemdDir, { recursive: true });
  await writeFile(servicePath, service);
  for (const unit of gatewayUnits) {
    const directory = path.join(userSystemdDir, `${unit}.d`);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'loop-engineering-dashboard.conf'), dashboardDropIn);
  }
  const reload = await run(args.systemctlBin, ['--user', 'daemon-reload']);
  if (reload.code !== 0) throw new Error(`Cannot reload user systemd units: ${(reload.stderr || reload.stdout).trim()}`);
  // A running dashboard keeps the old unit and code until it restarts;
  // try-restart leaves a stopped dashboard stopped.
  const restart = await run(args.systemctlBin, ['--user', 'try-restart', dashboardUnit]);
  report.restart = restart.code === 0 ? { ok: true } : { ok: false, detail: (restart.stderr || restart.stdout).trim() || `exit ${restart.code}` };
  if (!report.restart.ok) process.stderr.write(`warning: could not restart ${dashboardUnit}: ${report.restart.detail}; run systemctl --user restart ${dashboardUnit}\n`);
}

if (hint) process.stderr.write(`hint: ${hint}\n`);
console.log(args.json ? JSON.stringify(report, null, 2) : `${report.status}: ${report.dashboard}\nservice: ${report.service}\ngateways: ${gatewayUnits.join(', ')}${allowedHosts.length || autoAllowedHosts.length ? `\nallowed hosts: ${effectiveAllowedHosts.join(', ')}` : ''}`);
