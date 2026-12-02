#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

function parseArgs(argv) {
  const out = { root: process.cwd(), listen: 'localhost', host: null, port: 4174, tailscaleBin: 'tailscale', systemctlBin: 'systemctl', confirmInstall: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') out.root = path.resolve(argv[++i]);
    else if (arg === '--listen') out.listen = argv[++i];
    else if (arg === '--host') out.host = argv[++i];
    else if (arg === '--port') out.port = Number(argv[++i]);
    else if (arg === '--tailscale-bin') out.tailscaleBin = argv[++i];
    else if (arg === '--systemctl-bin') out.systemctlBin = argv[++i];
    else if (arg === '--confirm-install') out.confirmInstall = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!['localhost', 'tailscale'].includes(out.listen)) throw new Error('--listen must be localhost or tailscale.');
  if (out.host && out.listen === 'tailscale') throw new Error('--host cannot be combined with --listen tailscale.');
  if (out.host && !['127.0.0.1', '::1', 'localhost'].includes(out.host)) throw new Error('--host only accepts a loopback address; use --listen tailscale for Tailnet access.');
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) throw new Error('--port must be an integer from 1 to 65535.');
  return out;
}

// WorkingDirectory= takes the path literally (systemd does not decode C
// escapes there); only specifiers need escaping. Newlines cannot be encoded.
function systemdWorkingDirectory(value) {
  const text = String(value);
  if (/[\n\r]/.test(text)) throw new Error('Workspace path must not contain a newline.');
  return text.replace(/%/g, '%%');
}

// ExecStart= words are C-unescaped, then % specifiers are expanded in each
// word, and at run time $VAR/${VAR} are expanded in the arguments (not in the
// executable path). So escape every byte of the UTF-8 encoding outside a safe
// set as \xNN (a code point above 0xff is not a single \x escape), except that
// '%' is written '%%' (a decoded \x25 would still start a specifier) and '$'
// in an argument is written '$$' (a decoded \x24 would still be expanded).
// Pass { executable: true } for the program path, where '$' is literal.
function systemdEscapePath(value, { executable = false } = {}) {
  return [...Buffer.from(String(value))]
    .map((byte) => {
      const char = String.fromCharCode(byte);
      if (/[A-Za-z0-9/_.:-]/.test(char)) return char;
      if (char === '%') return '%%';
      if (char === '$' && !executable) return '$$';
      return `\\x${byte.toString(16).padStart(2, '0')}`;
    })
    .join('');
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

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('Usage: loop-engineering-dashboard-autostart-install --root <workspace> [--listen localhost|tailscale] [--port 4174] [--tailscale-bin tailscale] [--confirm-install] [--force] [--json]');
  process.exit(0);
}

const packageRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = path.join(packageRoot, 'bin', 'loop-engineering.mjs');
const userSystemdDir = path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), 'systemd', 'user');
const dashboardUnit = 'loop-engineering-dashboard.service';
const gatewayUnits = ['openclaw-gateway.service', 'hermes-gateway.service'];
const servicePath = path.join(userSystemdDir, dashboardUnit);
const host = args.listen === 'localhost' ? (args.host || '127.0.0.1') : await (async () => {
  const result = await run(args.tailscaleBin, ['ip', '-4']);
  if (result.code !== 0) throw new Error(`Cannot resolve Tailscale IPv4 address: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
  const addresses = result.stdout.split(/\s+/).filter(Boolean);
  if (addresses.length !== 1 || !/^100\.(?:\d{1,3}\.){2}\d{1,3}$/.test(addresses[0])) throw new Error(`Expected exactly one Tailscale IPv4 address, received: ${addresses.join(', ') || 'none'}`);
  return addresses[0];
})();
// A non-loopback dashboard answers only Host headers it is told about.
const nonLoopback = args.listen === 'tailscale' ? ` --allow-non-loopback --allowed-host ${host}:${args.port}` : '';
const service = `[Unit]\nDescription=Taskforce Loop Engineering project workspace\nAfter=network.target\n\n[Service]\nType=simple\nWorkingDirectory=${systemdWorkingDirectory(args.root)}\nExecStart=${systemdEscapePath(process.execPath, { executable: true })} ${systemdEscapePath(cli)} dashboard-serve --root ${systemdEscapePath(args.root)} --host ${host} --port ${args.port}${nonLoopback}\nRestart=on-failure\nRestartSec=3s\nNoNewPrivileges=true\nPrivateTmp=true\n\n[Install]\nWantedBy=default.target\n`;
const dropIn = `[Unit]\nWants=${dashboardUnit}\nAfter=${dashboardUnit}\n`;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
// There is one dashboard unit per user. Never silently repoint another
// workspace's dashboard at this one.
const existingService = await readFile(servicePath, 'utf8').catch(() => null);
// Units written before '$' and '%' were escaped as '$$'/'%%' used \x24/\x25.
const legacyEscapedRoot = [...Buffer.from(String(args.root))]
  .map((byte) => /[A-Za-z0-9/_.:-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`)
  .join('');
const servesThisRoot = (text) => text.includes(` --root ${systemdEscapePath(args.root)} `) || text.includes(` --root ${legacyEscapedRoot} `);
const conflict = existingService !== null && existingService !== service && !servesThisRoot(existingService);
const report = {
  status: args.confirmInstall ? 'installed' : 'plan_only',
  listen: args.listen,
  host,
  root: args.root,
  dashboard: `http://${host}:${args.port}/`,
  readOnly: true,
  conflict: conflict ? 'dashboard service already serves another workspace' : null,
  service: servicePath,
  serviceSha256: sha256(service),
  dropInSha256: sha256(dropIn),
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
    await writeFile(path.join(directory, 'loop-engineering-dashboard.conf'), dropIn);
  }
  const reload = await run(args.systemctlBin, ['--user', 'daemon-reload']);
  if (reload.code !== 0) throw new Error(`Cannot reload user systemd units: ${(reload.stderr || reload.stdout).trim()}`);
}

console.log(args.json ? JSON.stringify(report, null, 2) : `${report.status}: ${report.dashboard}\nservice: ${report.service}\ngateways: ${gatewayUnits.join(', ')}`);
