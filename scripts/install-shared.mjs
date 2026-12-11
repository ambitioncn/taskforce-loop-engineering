import { access, readFile, realpath, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

// Helpers shared by the OpenClaw and Hermes integration installers.

function locateBlock(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  if (start === -1) return null;
  const endIndex = text.indexOf(endMarker, start);
  if (endIndex === -1) throw new Error(`AGENTS.md has ${startMarker} without ${endMarker}; fix it by hand.`);
  const blockStart = text[start - 1] === '\n' ? start - 1 : start;
  let blockEnd = endIndex + endMarker.length;
  if (text[blockEnd] === '\n') blockEnd += 1;
  return { blockStart, blockEnd, existing: text.slice(blockStart, blockEnd) };
}

// Write the managed AGENTS.md block and return the exact block left in the
// file, which the manifest records so uninstall can remove it.
// - previousBlock: what this installer wrote last time (from its manifest).
//   An existing block that differs from it was edited by hand and is only
//   replaced with force.
// - Without a previous manifest, an existing block is kept unless force.
export async function applyManagedInstructions(file, block, { previousBlock, force = false, startMarker, endMarker }) {
  const text = await readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
  const found = locateBlock(text, startMarker, endMarker);
  if (!found) {
    await writeFile(file, `${text}${block}`);
    return block;
  }
  if (!force && previousBlock === undefined) return found.existing;
  if (!force && found.existing !== previousBlock) {
    throw new Error('The managed Loop Engineering block in AGENTS.md was edited by hand; restore it, remove it, or rerun with --force.');
  }
  await writeFile(file, `${text.slice(0, found.blockStart)}${block}${text.slice(found.blockEnd)}`);
  return block;
}

export const dashboardUnit = 'loop-engineering-dashboard.service';
export const dashboardDropIn = `[Unit]\nWants=${dashboardUnit}\nAfter=${dashboardUnit}\n`;

// WorkingDirectory= takes the path literally (systemd does not decode C
// escapes there); only specifiers need escaping. Newlines cannot be encoded.
export function systemdWorkingDirectory(value) {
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
export function systemdEscapePath(value, { executable = false } = {}) {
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

// The inverse of systemdEscapePath, also for units written before '$' and '%'
// were escaped as '$$'/'%%' (those used \x24/\x25).
function decodeSystemdWord(word) {
  const bytes = [];
  for (let i = 0; i < word.length;) {
    if (word[i] === '\\' && word[i + 1] === 'x' && /^[0-9a-fA-F]{2}$/.test(word.slice(i + 2, i + 4))) { bytes.push(parseInt(word.slice(i + 2, i + 4), 16)); i += 4; }
    else if ((word[i] === '%' || word[i] === '$') && word[i + 1] === word[i]) { bytes.push(word.charCodeAt(i)); i += 2; }
    else { const char = String.fromCodePoint(word.codePointAt(i)); bytes.push(...Buffer.from(char)); i += char.length; }
  }
  return Buffer.from(bytes).toString('utf8');
}

// A Host header value the dashboard may be reached by: a DNS name or IPv4
// address, or a bracketed IPv6 address, with an optional port (the dashboard
// port is added when it is missing, since browsers send it). Anything else
// could not be written into ExecStart safely.
const allowedHostPattern = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;
export function normalizeAllowedHost(value, port) {
  const text = String(value ?? '').trim().toLowerCase().replace(/\.(?=(?::\d+)?$)/, '');
  if (!allowedHostPattern.test(text)) throw new Error(`--allowed-host ${JSON.stringify(String(value))} is not a host name, IPv4 address or [IPv6] address with an optional :port.`);
  return /(?:^[^[]*|\])(?::\d{1,5})$/.test(text) ? text : `${text}:${port}`;
}

export function dashboardServiceSource({ execPath, cli, root, host, port, allowNonLoopback, allowedHosts = [] }) {
  const flags = `${allowNonLoopback ? ' --allow-non-loopback' : ''}${allowedHosts.map((value) => ` --allowed-host ${value}`).join('')}`;
  return `[Unit]\nDescription=Taskforce Loop Engineering project workspace\nAfter=network.target\n\n[Service]\nType=simple\nWorkingDirectory=${systemdWorkingDirectory(root)}\nExecStart=${systemdEscapePath(execPath, { executable: true })} ${systemdEscapePath(cli)} dashboard-serve --root ${systemdEscapePath(root)} --host ${host} --port ${port}${flags}\nRestart=on-failure\nRestartSec=3s\nNoNewPrivileges=true\nPrivateTmp=true\n\n[Install]\nWantedBy=default.target\n`;
}

const dashboardTemplate = /^\[Unit\]\nDescription=Taskforce Loop Engineering project workspace\nAfter=network\.target\n\n\[Service\]\nType=simple\nWorkingDirectory=([^\n]*)\nExecStart=([^\n]*)\nRestart=on-failure\nRestartSec=3s\nNoNewPrivileges=true\nPrivateTmp=true\n\n\[Install\]\nWantedBy=default\.target\n$/;

// Read a dashboard unit. `root` is the workspace its ExecStart serves (null
// when there is none). `generated` is true only for a unit exactly in the
// shape dashboard-autostart-install writes (any package version or location,
// any listen mode) for that root: what an uninstall may remove.
export function parseDashboardUnit(text) {
  if (typeof text !== 'string') return null;
  const execStart = /^ExecStart=(.*)$/m.exec(text)?.[1] ?? '';
  const words = execStart.split(' ');
  const rootIndex = words.indexOf('--root');
  const root = words.includes('dashboard-serve') && rootIndex !== -1 && words[rootIndex + 1] ? decodeSystemdWord(words[rootIndex + 1]) : null;
  const result = { root, generated: false, host: null, port: null, listen: null, allowNonLoopback: false, allowedHosts: [] };
  const exact = /^(\S+) (\S+) dashboard-serve --root (\S+) --host (\S+) --port (\d+)((?: \S+)*)$/.exec(execStart);
  if (!root || !exact) return result;
  const flags = exact[6].split(' ').filter(Boolean);
  for (let i = 0; i < flags.length; i += 1) {
    if (flags[i] === '--allow-non-loopback' && !result.allowNonLoopback) result.allowNonLoopback = true;
    else if (flags[i] === '--allowed-host' && flags[i + 1]) result.allowedHosts.push(flags[++i]);
    else return result;
  }
  result.host = exact[4]; result.port = Number(exact[5]);
  result.listen = ['127.0.0.1', '::1', 'localhost'].includes(result.host) ? 'localhost' : 'tailscale';
  const template = dashboardTemplate.exec(text);
  result.generated = Boolean(template)
    && template[1].replace(/%%/g, '%') === root
    && decodeSystemdWord(exact[2]).endsWith('/bin/loop-engineering.mjs');
  return result;
}

// The per-user systemd directory the installers write units into. Managers
// compute it themselves instead of trusting paths from a workspace manifest.
export function userSystemdDir(env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || '', '.config'), 'systemd', 'user');
}

// The dashboard unit when it serves `root`, else null.
export async function dashboardForRoot(root, systemdDir = userSystemdDir()) {
  const parsed = parseDashboardUnit(await readFile(dashboardPaths(systemdDir).service, 'utf8').catch(() => null));
  return parsed?.root && path.resolve(parsed.root) === path.resolve(root) ? parsed : null;
}

// The dashboard settings an integration installer uses for what the operator
// did not pass: the existing unit for this workspace wins (the other
// integration shares it), then this integration's previous manifest, then the
// defaults. Values from the manifest are workspace data and are validated.
export async function dashboardSettings({ root, listen = null, allowedHosts = null, previousDashboard }) {
  const existing = await dashboardForRoot(root);
  const recordedListen = ['localhost', 'tailscale'].includes(previousDashboard?.listen) ? previousDashboard.listen : null;
  const effective = listen ?? existing?.listen ?? recordedListen ?? 'localhost';
  const source = listen ? 'explicit' : existing?.listen ? 'existing_unit' : recordedListen ? 'manifest' : 'default';
  let hosts = allowedHosts;
  if (hosts === null && !existing?.listen && Array.isArray(previousDashboard?.allowedHosts) && previousDashboard.allowedHosts.length) {
    hosts = previousDashboard.allowedHosts.map((value) => normalizeAllowedHost(value, 4174));
  }
  return { listen: effective, source, allowedHosts: hosts, previousListen: existing?.listen && existing.listen !== effective ? existing.listen : null };
}

export function dashboardNote(choice) {
  if (choice.previousListen) return ` (switches the existing dashboard from ${choice.previousListen} to ${choice.listen})`;
  if (choice.source === 'existing_unit') return ' (kept from the existing dashboard unit; pass --dashboard-listen to change it)';
  return '';
}

// Doctor checks for the shared dashboard, following what the install
// manifest records: a dashboard skipped because another workspace owned it is
// not managed here; otherwise the unit and this gateway's drop-in must exist
// and the unit must serve this workspace.
export async function dashboardDoctorChecks({ root, manifest, gateway, systemdDir = userSystemdDir() }) {
  const paths = dashboardPaths(systemdDir);
  const display = (file) => path.relative(root, file);
  if (manifest?.dashboard?.skipped) {
    return [{ id: 'dashboard', ok: true, managed: false, detail: `not managed by this workspace (${manifest.dashboard.skipped} at install time); rerun the installer to manage it here once that workspace no longer uses it` }];
  }
  const checks = [];
  const exists = (file) => access(file).then(() => true, () => false);
  for (const file of [paths.service, paths.dropIns[gateway]]) checks.push({ id: `file:${display(file)}`, ok: await exists(file) });
  const parsed = parseDashboardUnit(await readFile(paths.service, 'utf8').catch(() => null));
  if (parsed) {
    const ok = Boolean(parsed.root) && path.resolve(parsed.root) === path.resolve(root);
    checks.push({ id: 'dashboard_workspace', ok, detail: ok ? `${dashboardUnit} serves this workspace` : `${dashboardUnit} serves ${parsed.root ?? 'an unrecognised command'}, not this workspace` });
  }
  return checks;
}

// The queue a doctor checks: --queue, else the installed queue.
export function installedQueue(explicit, manifest) {
  if (explicit) return explicit;
  const recorded = manifest?.queue;
  return typeof recorded === 'string' && /^[a-zA-Z0-9._-]+$/.test(recorded) ? recorded : 'agent-tasks';
}

// The OpenClaw worker agent the doctor checks: --worker-agent, else the agent
// the installed dispatcher sends tasks to (recorded in the install manifest),
// else 'main'. Returns where it came from so the report can say so.
export function installedWorkerAgent(explicit, manifest) {
  if (explicit) return { workerAgent: explicit, source: 'explicit' };
  const recorded = manifest?.workerAgent;
  if (typeof recorded === 'string' && /^[a-zA-Z0-9._-]+$/.test(recorded)) return { workerAgent: recorded, source: 'install_manifest' };
  return { workerAgent: 'main', source: 'default' };
}

// Install the per-user dashboard unit unless it already serves another
// workspace. Returns the manifest record, including what to remove on
// uninstall. allowedHosts null keeps the operator-added hosts of the existing
// unit for this workspace.
export async function installDashboardUnlessShared({ root, listen, allowedHosts = null, tailscaleBin, systemctlBin, run }) {
  const installer = fileURLToPath(new URL('./dashboard-autostart-install.mjs', import.meta.url));
  const args = [installer, '--root', root, '--listen', listen, '--tailscale-bin', tailscaleBin, '--systemctl-bin', systemctlBin, ...(allowedHosts ?? []).flatMap((value) => ['--allowed-host', value]), '--json'];
  const planned = await run(process.execPath, args, { cwd: root });
  if (planned.code !== 0) throw new Error(`Cannot plan Dashboard gateway autostart: ${(planned.stderr || planned.stdout).trim()}`);
  const plan = JSON.parse(planned.stdout);
  if (plan.conflict) return { listen, allowedHosts: allowedHosts ?? [], tailscaleBin, installed: false, skipped: plan.conflict };
  const installed = await run(process.execPath, [...args, '--confirm-install'], { cwd: root });
  if (installed.code !== 0) throw new Error(`Cannot install Dashboard gateway autostart: ${(installed.stderr || installed.stdout).trim()}`);
  const report = JSON.parse(installed.stdout);
  return {
    listen,
    allowedHosts: report.allowedHosts ?? [],
    autoAllowedHosts: report.autoAllowedHosts ?? [],
    ...(report.hint ? { hint: report.hint } : {}),
    ...(report.restart ? { restart: report.restart } : {}),
    tailscaleBin,
    installed: true,
    unit: dashboardUnit,
    service: report.service,
    serviceSha256: report.serviceSha256,
    dropIns: report.gatewayDropIns,
    dropInSha256: report.dropInSha256
  };
}

// Scheduler unit names carry the queue but not the workspace, so another
// workspace with the same queue name already owns the unit. Returns a message
// when the existing scheduler service runs in a different workspace.
export async function schedulerCollision({ root, serviceFile, queue }) {
  const text = await readFile(serviceFile, 'utf8').catch(() => null);
  const workingDirectory = text === null ? undefined : /^WorkingDirectory=(.*)$/m.exec(text)?.[1];
  if (workingDirectory === undefined) return null;
  const workspace = workingDirectory.replace(/%%/g, '%');
  if (path.resolve(workspace) === path.resolve(root)) return null;
  return `${path.basename(serviceFile)} already runs the scheduler of another workspace (WorkingDirectory=${workspace}). Scheduler units are named per user and queue, not per workspace, so two workspaces cannot both use queue ${queue}; install this workspace with another --queue. --force does not override this.`;
}

export async function resolveExecutable(command) {
  const exists = (file) => access(file).then(() => true, () => false);
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    const resolved = path.resolve(command);
    if (!await exists(resolved)) throw new Error(`Executable not found: ${resolved}`);
    return resolved;
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, command);
    if (await exists(candidate)) return candidate;
  }
  throw new Error(`Executable not found on PATH: ${command}`);
}

// Install manifests live in the workspace, where a worker can edit them, so a
// program a manifest names is only run when it is what the default name
// resolves to on PATH, or when the operator names it with the flag.
export async function trustedBinary({ explicit, recorded, defaultName, flag }) {
  if (explicit) return resolveExecutable(explicit);
  const value = typeof recorded === 'string' && recorded ? recorded : defaultName;
  const onPath = await resolveExecutable(defaultName).catch(() => null);
  if (value === defaultName) {
    if (!onPath) throw new Error(`Executable not found on PATH: ${defaultName}; pass ${flag} <path>.`);
    return onPath;
  }
  // /bin/systemctl and /usr/bin/systemctl are one program on usr-merged
  // systems, so compare where the paths lead, not how they are spelled.
  const real = (file) => realpath(file).catch(() => null);
  const recordedReal = path.isAbsolute(value) ? await real(value) : null;
  if (recordedReal && onPath && recordedReal === await real(onPath)) return onPath;
  if (path.isAbsolute(value) && !recordedReal) {
    const remedy = onPath ? `rerun with ${flag} ${JSON.stringify(onPath)} to use ${defaultName} from PATH, or ${flag} <path> for another program` : `rerun with ${flag} <path of the current ${defaultName}>`;
    throw new Error(`The install manifest records ${flag.slice(2)} ${JSON.stringify(value)}, which no longer exists; ${remedy}.`);
  }
  throw new Error(`The install manifest records ${flag.slice(2)} ${JSON.stringify(value)}, which is not ${defaultName} on PATH. The manifest is workspace data and is not trusted to choose a program to run; check that program, then rerun with ${flag} ${JSON.stringify(value)}.`);
}

// The dashboard unit and gateway drop-ins exactly where
// dashboard-autostart-install writes them.
export function dashboardPaths(systemdDir) {
  return {
    service: path.join(systemdDir, dashboardUnit),
    dropIns: {
      openclaw: path.join(systemdDir, 'openclaw-gateway.service.d', 'loop-engineering-dashboard.conf'),
      hermes: path.join(systemdDir, 'hermes-gateway.service.d', 'loop-engineering-dashboard.conf')
    }
  };
}

export const integrationManifests = { openclaw: 'runtime/loop-engineering-openclaw-install.json', hermes: 'runtime/loop-engineering-hermes-install.json', workbuddy: 'runtime/loop-engineering-workbuddy-install.json' };

// Other integrations in this workspace whose manifest still records the
// shared per-user dashboard as installed.
export async function otherDashboardUsers(root, platform) {
  const users = [];
  for (const [other, relative] of Object.entries(integrationManifests)) {
    if (other === platform) continue;
    const manifest = await readFile(path.join(root, relative), 'utf8').then(JSON.parse).catch(() => null);
    if (manifest?.dashboard?.installed) users.push(other);
  }
  return users;
}

// The dashboard files an uninstall of `platform` may remove: everything when
// no other integration in the workspace still uses the dashboard, otherwise
// only this integration's gateway drop-in. Paths come from the manager's own
// systemd directory, never from the manifest. The unit counts as this
// workspace's when it is a unit this package generates and it serves this
// root. The install-time hash is not used: the other integration's install or
// upgrade rewrites the shared unit, which made it look changed.
export async function dashboardRemoval({ root, platform, manifest, systemdDir }) {
  if (!manifest.dashboard?.installed) return { files: [], owned: false, sharedWith: [], reason: null };
  const expected = dashboardPaths(systemdDir);
  const read = (file) => readFile(file, 'utf8').catch(() => null);
  const service = await read(expected.service);
  const parsed = parseDashboardUnit(service);
  const servesRoot = Boolean(parsed?.root) && path.resolve(parsed.root) === path.resolve(root);
  const clean = servesRoot && parsed.generated;
  const reason = service === null ? null : !servesRoot ? 'serves another workspace' : !clean ? 'edited by hand' : null;
  const files = [{ path: expected.service, kind: 'service', present: service !== null, clean }];
  for (const [owner, file] of Object.entries(expected.dropIns)) {
    const content = await read(file);
    files.push({ path: file, kind: 'dropIn', gateway: owner, present: content !== null, clean: content === dashboardDropIn });
  }
  const sharedWith = await otherDashboardUsers(root, platform);
  return { files, owned: clean, sharedWith, reason };
}

const integrationLabels = { openclaw: 'OpenClaw', hermes: 'Hermes', workbuddy: 'WorkBuddy' };
const integrationDispatchers = { openclaw: 'node scripts/loops/openclaw-loop-dispatch.mjs', hermes: 'node scripts/loops/hermes-loop-dispatch.mjs', workbuddy: 'node scripts/loops/workbuddy-loop-dispatch.mjs' };
const readManifest = (root, platform) => readFile(path.join(root, integrationManifests[platform]), 'utf8').then(JSON.parse).catch(() => null);

// Quote a value for a POSIX shell command printed as advice. Values from a
// workspace manifest are data a worker could have edited.
export function shellQuote(value) {
  const text = String(value);
  return /^[A-Za-z0-9._/:@%+=,-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

// The recorded program when it is not what `defaultName` finds on PATH, so
// printed advice must name it; else null.
export async function nonDefaultBinary(recorded, defaultName) {
  if (typeof recorded !== 'string' || !recorded || recorded === defaultName) return null;
  const onPath = await resolveExecutable(defaultName).catch(() => null);
  const real = (file) => realpath(file).catch(() => null);
  const recordedReal = path.isAbsolute(recorded) ? await real(recorded) : null;
  if (onPath && recordedReal && recordedReal === await real(onPath)) return null;
  return recorded;
}

const quotedFlags = (pairs) => pairs.flatMap(([flag, value]) => [flag, shellQuote(value)]);
// Flags naming each program the install recorded that is not the default on
// PATH (the managers and installers refuse a recorded program they are not
// told about), for printed commands. `programs` lists [flag, recorded,
// defaultName].
async function recordedBinaryFlags(programs) {
  const pairs = [];
  for (const [flag, recorded, defaultName] of programs) {
    const value = await nonDefaultBinary(recorded, defaultName);
    if (value) pairs.push([flag, value]);
  }
  return pairs;
}
const recordedListen = async (root, manifest) => (await dashboardForRoot(root))?.listen ?? (['localhost', 'tailscale'].includes(manifest?.dashboard?.listen) ? manifest.dashboard.listen : 'localhost');

// The manager command for `action` (uninstall or upgrade) of the
// integration whose manifest is `manifest`, as printed advice.
export async function manageCommand({ root, platform, manifest, action }) {
  const programs = [['--systemctl-bin', manifest?.systemctlBin, 'systemctl']];
  if (platform === 'openclaw' && action === 'upgrade') {
    programs.push(['--openclaw-bin', manifest?.openclawBin, 'openclaw']);
    if (manifest?.workerRuntime === 'claude-code') programs.push(['--claude-bin', manifest?.claudeBin, 'claude']);
    if (await recordedListen(root, manifest) === 'tailscale') programs.push(['--tailscale-bin', manifest?.dashboard?.tailscaleBin, 'tailscale']);
  }
  const confirm = action === 'upgrade' ? '--confirm-upgrade' : '--confirm-uninstall';
  return [`loop-engineering-${platform}-manage`, '--root', shellQuote(root), '--action', action, confirm, ...quotedFlags(await recordedBinaryFlags(programs))].join(' ');
}

// The Hermes installer rerun that regenerates this workspace's integration as
// recorded: the dashboard settings in use (so it cannot switch a Tailnet
// dashboard back to localhost or drop its extra host names) and the programs
// the install recorded when they are not the defaults on PATH. Every value
// is shell-quoted.
export async function hermesInstallCommand({ root, manifest, queue, language }) {
  const listen = await recordedListen(root, manifest);
  const hosts = (Array.isArray(manifest?.dashboard?.allowedHosts) ? manifest.dashboard.allowedHosts : []).flatMap((value) => { try { return [normalizeAllowedHost(value, 4174)]; } catch { return []; } });
  const programs = await recordedBinaryFlags([['--hermes-bin', manifest?.hermesBin, 'hermes'], ['--systemctl-bin', manifest?.systemctlBin, 'systemctl']]);
  const tailscale = listen === 'tailscale' ? await recordedBinaryFlags([['--tailscale-bin', manifest?.dashboard?.tailscaleBin, 'tailscale']]) : [];
  const flags = [...programs, ['--dashboard-listen', listen], ...hosts.map((value) => ['--allowed-host', value]), ...tailscale];
  return ['loop-engineering-hermes-install', '--root', shellQuote(root), ...quotedFlags([['--queue', queue], ['--language', language]]), '--confirm-install', '--force', ...quotedFlags(flags)].join(' ');
}

// The WorkBuddy installer rerun that regenerates this workspace's integration
// as recorded: its queue, permission mode, model, language and the CodeBuddy
// CLI when it is not the one on PATH. Every value is shell-quoted.
export async function workbuddyInstallCommand({ root, manifest, queue }) {
  const language = manifest?.language === 'zh' ? 'zh' : 'en';
  const options = [['--queue', queue]];
  if (typeof manifest?.permissionMode === 'string' && manifest.permissionMode) options.push(['--permission-mode', manifest.permissionMode]);
  if (typeof manifest?.model === 'string' && manifest.model) options.push(['--model', manifest.model]);
  options.push(['--language', language]);
  const programs = await recordedBinaryFlags([['--codebuddy-bin', manifest?.codebuddyBin, 'codebuddy']]);
  return ['loop-engineering-workbuddy-install', '--root', shellQuote(root), ...quotedFlags([...options, ...programs]), '--confirm-install', '--force'].join(' ');
}

// Both manifests record one queue: workspaces installed before
// integrationQueueConflict existed. The queue config dispatches to whichever
// was installed last; its own files are still as recorded, so it is
// uninstalled first, the other is then upgraded to restore its queue config,
// and the first is reinstalled on a queue of its own.
async function sharedQueueRecovery({ root, queue }) {
  const dispatcher = await readFile(path.join(root, 'configs/loops/queues', `${queue}.json`), 'utf8').then((value) => JSON.parse(value).dispatcher).catch(() => null);
  const owner = Object.keys(integrationDispatchers).find((name) => integrationDispatchers[name] === dispatcher);
  const head = `Both the OpenClaw and Hermes integrations of this workspace record queue ${queue} (installed before the installers refused this), but one queue has one dispatcher`;
  if (!owner) return `${head}, and configs/loops/queues/${queue}.json dispatches to neither. Restore or remove that file by hand, uninstall one integration, then install it again with another --queue.`;
  const other = owner === 'openclaw' ? 'hermes' : 'openclaw';
  const manifests = { openclaw: await readManifest(root, 'openclaw'), hermes: await readManifest(root, 'hermes') };
  const hermesLanguage = manifests.hermes?.language === 'zh' ? 'zh' : 'en';
  // Name the recorded programs and dashboard settings, as the doctors do, so
  // following this advice neither stops at an unknown program nor changes the
  // dashboard.
  const restore = other === 'openclaw'
    ? await manageCommand({ root, platform: 'openclaw', manifest: manifests.openclaw, action: 'upgrade' })
    : await hermesInstallCommand({ root, manifest: manifests.hermes, queue, language: hermesLanguage });
  const uninstall = await manageCommand({ root, platform: owner, manifest: manifests[owner], action: 'uninstall' });
  return `${head}; its queue config now dispatches to ${integrationLabels[owner]}, so ${integrationLabels[other]} tasks go to ${integrationLabels[owner]}. To separate them: (1) ${uninstall}; (2) ${restore} to restore the ${integrationLabels[other]} queue config; (3) install ${integrationLabels[owner]} again with another queue, for example --queue ${owner}-tasks. --force does not override this.`;
}

// The other integrations of this workspace whose manifest records `queue`.
async function integrationsOnQueue(root, platform, queue) {
  const owners = [];
  for (const other of Object.keys(integrationManifests)) {
    if (other !== platform && (await readManifest(root, other))?.queue === queue) owners.push(other);
  }
  return owners;
}

// Recovery advice when `platform` and `other` both record one queue. The
// detailed steps exist for OpenClaw and Hermes, whose installers could share a
// queue before integrationQueueConflict; the WorkBuddy installer never could.
async function sharedQueueSteps({ root, queue, platform, other }) {
  if ([platform, other].every((name) => name === 'openclaw' || name === 'hermes')) return sharedQueueRecovery({ root, queue });
  return `The ${integrationLabels[platform]} and ${integrationLabels[other]} integrations of this workspace both record queue ${queue}, but one queue has one dispatcher. Uninstall one of them (${await manageCommand({ root, platform, manifest: await readManifest(root, platform), action: 'uninstall' })}), then install it again with another --queue. --force does not override this.`;
}

// A queue has one queue config and one dispatcher, so the integrations of a
// workspace must use different queues: installing one on another's queue
// (with --force) rewrote its queue config, sent its tasks to the wrong
// platform and left it unable to uninstall. Returns null, or why `platform`
// may not install `queue` here. --force does not override this.
export async function integrationQueueConflict({ root, platform, queue }) {
  const [other] = await integrationsOnQueue(root, platform, queue);
  if (!other) return null;
  if ((await readManifest(root, platform))?.queue === queue) return sharedQueueSteps({ root, queue, platform, other });
  return `The ${integrationLabels[other]} integration of this workspace manages queue ${queue} (${integrationManifests[other]}); installing ${integrationLabels[platform]} on it would replace that queue config and send ${integrationLabels[other]} tasks to ${integrationLabels[platform]}. Install ${integrationLabels[platform]} with another queue, for example --queue ${platform}-tasks. --force does not override this.`;
}

// The recovery advice for a manager of `platform` while another integration
// records the same queue, else null.
export async function sharedQueueAdvice({ root, platform, queue }) {
  const [other] = await integrationsOnQueue(root, platform, queue);
  return other ? sharedQueueSteps({ root, queue, platform, other }) : null;
}

// Whether this user's systemd manager outlives their login (linger). Without
// it the user timers that run the scheduler stop after a reboot or logout
// until the user logs in again. 'yes', 'no', or null when it cannot be told
// (no loginctl, no systemd, a container).
async function runQuiet(bin, args) {
  const { spawn } = await import('node:child_process');
  return new Promise((resolve) => {
    let out = '';
    let child;
    try { child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { resolve(null); return; }
    child.stdout.on('data', (chunk) => { out += chunk; }); child.stderr.on('data', (chunk) => { out += chunk; });
    const timer = setTimeout(() => { child.kill(); resolve(null); }, 5000);
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out: out.trim() }); });
  });
}

function currentUser() {
  try { return os.userInfo().username; } catch { return process.env.USER ?? process.env.LOGNAME ?? null; }
}

export async function userLinger({ loginctlBin = 'loginctl', user = currentUser() } = {}) {
  if (process.platform !== 'linux' && loginctlBin === 'loginctl') return null;
  if (!user) return null;
  // Without --value (systemd before 230) the answer is "Linger=yes".
  const result = await runQuiet(loginctlBin, ['show-user', user, '--property=Linger']);
  if (!result) return null;
  // logind does not know a user who is neither logged in nor lingering.
  if (result.code !== 0) return /not logged in or lingering|no such user/i.test(result.out) ? 'no' : null;
  const value = result.out.replace(/^Linger=/, '').trim();
  return value === 'yes' ? 'yes' : value === 'no' ? 'no' : null;
}

const lingerCommand = (user) => `loginctl enable-linger ${shellQuote(user)}`;

export function lingerAdvice(user, language = 'en') {
  return language === 'zh'
    ? `用户 ${user} 未开启 linger：机器重启或注销后，运行调度器的 systemd 用户定时器会停止，loop 不再自动推进，直到再次登录。开启：${lingerCommand(user)}（如果提示权限不足，用 sudo ${lingerCommand(user)}），或在安装／升级命令后加上 --enable-linger。`
    : `Lingering is off for user ${user}: after a reboot or logout the systemd user timer that runs the scheduler stops, and the loop does not move until the user logs in again. Turn it on with ${lingerCommand(user)} (with sudo if that is refused), or add --enable-linger to the install or upgrade command.`;
}

// At install: report lingering, and turn it on only when asked
// (--enable-linger). It changes how all of the user's services run, so it is
// never turned on silently; without sudo, a refusal is reported with the
// command to run.
export async function ensureLinger({ loginctlBin = 'loginctl', enable = false, language = 'en', user = currentUser() } = {}) {
  const before = await userLinger({ loginctlBin, user });
  if (before === 'yes') return { status: 'enabled', user };
  // Unknown and not asked: nothing to say (no systemd, a container).
  if (before === null && !enable) return { status: 'unknown' };
  if (!enable) return { status: 'disabled', user, hint: lingerAdvice(user, language) };
  if (!user) return { status: 'unknown' };
  const result = await runQuiet(loginctlBin, ['enable-linger', user]);
  if (result?.code === 0 && await userLinger({ loginctlBin, user }) === 'yes') return { status: 'turned_on', user };
  return { status: 'enable_failed', user, error: result?.out ?? 'no answer', hint: language === 'zh'
    ? `无法为用户 ${user} 开启 linger（${result?.out || '无响应'}）。请运行：sudo ${lingerCommand(user)}`
    : `Could not turn on lingering for user ${user} (${result?.out || 'no answer'}). Run: sudo ${lingerCommand(user)}` };
}

// The doctor's warning when lingering is off (null when on or unknown).
export async function lingerWarning({ loginctlBin = 'loginctl', language = 'en' } = {}) {
  const user = currentUser();
  return await userLinger({ loginctlBin, user }) === 'no' ? { id: 'linger_disabled', detail: lingerAdvice(user, language) } : null;
}

// Whether the scheduler timer runs. A warning, not a failure: without a user
// systemd session (CI, a container, an SSH login without lingering) the state
// cannot be read, and then nothing is reported.
export async function schedulerTimerWarning({ systemctlBin = 'systemctl', timer, language = 'en' }) {
  const { spawn } = await import('node:child_process');
  const result = await new Promise((resolve) => {
    let out = '';
    const child = spawn(systemctlBin, ['--user', 'is-active', timer], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => { out += chunk; }); child.stderr.on('data', (chunk) => { out += chunk; });
    // A hung user bus must not hang the doctor: no answer is no warning.
    const timer_ = setTimeout(() => { child.kill(); resolve(null); }, 5000);
    child.on('error', () => { clearTimeout(timer_); resolve(null); });
    child.on('close', (code) => { clearTimeout(timer_); resolve({ code, out: out.trim() }); });
  });
  if (!result || result.code === 0 || /failed to connect|no medium|not been booted|bus/i.test(result.out)) return null;
  return { id: 'scheduler_timer_inactive', detail: language === 'zh'
    ? `${timer} 当前状态为 ${result.out || '未运行'}：排队的任务不会自动运行。用 systemctl --user enable --now ${timer} 启动它。`
    : `${timer} is ${result.out || 'not active'}: queued tasks will not run on their own. Start it with systemctl --user enable --now ${timer}.` };
}
