import { access, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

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

// Install the per-user dashboard unit unless it already serves another
// workspace. Returns the manifest record, including what to remove on
// uninstall.
export async function installDashboardUnlessShared({ root, listen, tailscaleBin, systemctlBin, run }) {
  const installer = fileURLToPath(new URL('./dashboard-autostart-install.mjs', import.meta.url));
  const args = [installer, '--root', root, '--listen', listen, '--tailscale-bin', tailscaleBin, '--systemctl-bin', systemctlBin, '--json'];
  const planned = await run(process.execPath, args, { cwd: root });
  if (planned.code !== 0) throw new Error(`Cannot plan Dashboard gateway autostart: ${(planned.stderr || planned.stdout).trim()}`);
  const plan = JSON.parse(planned.stdout);
  if (plan.conflict) return { listen, tailscaleBin, installed: false, skipped: plan.conflict };
  const installed = await run(process.execPath, [...args, '--confirm-install'], { cwd: root });
  if (installed.code !== 0) throw new Error(`Cannot install Dashboard gateway autostart: ${(installed.stderr || installed.stdout).trim()}`);
  const report = JSON.parse(installed.stdout);
  return {
    listen,
    tailscaleBin,
    installed: true,
    unit: 'loop-engineering-dashboard.service',
    service: report.service,
    serviceSha256: report.serviceSha256,
    dropIns: report.gatewayDropIns,
    dropInSha256: report.dropInSha256
  };
}

// The per-user systemd directory the installers write units into. Managers
// compute it themselves instead of trusting paths from a workspace manifest.
export function userSystemdDir(env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || '', '.config'), 'systemd', 'user');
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
  if (path.isAbsolute(value) && path.resolve(value) === onPath) return onPath;
  throw new Error(`The install manifest records ${flag.slice(2)} ${JSON.stringify(value)}, which is not ${defaultName} on PATH. The manifest is workspace data and is not trusted to choose a program to run; check that program, then rerun with ${flag} ${JSON.stringify(value)}.`);
}

// The dashboard unit and gateway drop-ins exactly where
// dashboard-autostart-install writes them.
export function dashboardPaths(systemdDir) {
  return {
    service: path.join(systemdDir, 'loop-engineering-dashboard.service'),
    dropIns: {
      openclaw: path.join(systemdDir, 'openclaw-gateway.service.d', 'loop-engineering-dashboard.conf'),
      hermes: path.join(systemdDir, 'hermes-gateway.service.d', 'loop-engineering-dashboard.conf')
    }
  };
}

const integrationManifests = { openclaw: 'runtime/loop-engineering-openclaw-install.json', hermes: 'runtime/loop-engineering-hermes-install.json' };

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
// systemd directory, never from the manifest.
export async function dashboardRemoval({ root, platform, manifest, systemdDir, sha256 }) {
  if (!manifest.dashboard?.installed) return { files: [], owned: false, sharedWith: [] };
  const expected = dashboardPaths(systemdDir);
  const read = (file) => readFile(file, 'utf8').catch(() => null);
  const service = await read(expected.service);
  const files = [{ path: expected.service, kind: 'service', present: service !== null, clean: service !== null && sha256(service) === manifest.dashboard.serviceSha256 }];
  for (const [owner, file] of Object.entries(expected.dropIns)) {
    const content = await read(file);
    files.push({ path: file, kind: 'dropIn', gateway: owner, present: content !== null, clean: content !== null && sha256(content) === manifest.dashboard.dropInSha256 });
  }
  const sharedWith = await otherDashboardUsers(root, platform);
  return { files, owned: files[0].clean, sharedWith };
}
