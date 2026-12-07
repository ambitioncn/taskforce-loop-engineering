#!/usr/bin/env node
// Plan-first, hash-audited removal of a WorkBuddy integration installed by
// loop-engineering-workbuddy-install. It removes only the files the install
// manifest records and that are unchanged, unloads and removes the workspace's
// scheduled job (a LaunchAgent or a Task Scheduler task), and keeps queue
// runtime and evidence. The user-level skill
// serves every workspace, so it is removed only with --remove-user-skill.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, readFile, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { sharedQueueAdvice } from './install-shared.mjs';
import { PLATFORMS, SKILL_MARKER, decodeGeneratedFile, defaultSchedulerBin, stopQueueRunner, scheduledJob, userSkillFile, workbuddyFiles } from './workbuddy-sources.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
async function exists(file) { try { await access(file); return true; } catch { return false; } }
function run(command, args) { return new Promise((resolve) => { let stderr = ''; const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }); child.stderr.on('data', (chunk) => { stderr += chunk; }); child.on('error', (error) => resolve({ code: 127, stderr: error.message })); child.on('close', (code) => resolve({ code: code ?? 1, stderr })); }); }
function parseArgs(argv) {
  const out = { root: process.cwd(), action: 'uninstall-plan', json: false, confirm: false, removeUserSkill: false, schedulerBin: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') { const next = argv[++i]; if (next === undefined || next.startsWith('--')) throw new Error('Missing value for --root'); out.root = path.resolve(next); }
    else if (arg === '--action') { const next = argv[++i]; if (next === undefined || next.startsWith('--')) throw new Error('Missing value for --action'); out.action = next; }
    else if (arg === '--confirm-uninstall') out.confirm = true;
    else if (arg === '--remove-user-skill') out.removeUserSkill = true;
    else if (arg === '--scheduler-bin') { const next = argv[++i]; if (next === undefined || next.startsWith('--')) throw new Error('Missing value for --scheduler-bin'); out.schedulerBin = next; }
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log('Usage: loop-engineering-workbuddy-manage --action uninstall-plan|uninstall [--root workspace] [--confirm-uninstall] [--remove-user-skill] [--scheduler-bin launchctl|schtasks] [--json]\nUpgrade by rerunning loop-engineering-workbuddy-install with --confirm-install --force.'); return; }
  if (!['uninstall-plan', 'uninstall'].includes(args.action)) throw new Error('Unsupported action. Use uninstall-plan or uninstall; upgrade by rerunning loop-engineering-workbuddy-install with --confirm-install --force.');
  if (args.action === 'uninstall' && !args.confirm) throw new Error('uninstall requires --confirm-uninstall.');
  const manifestFile = path.join(args.root, 'runtime', 'loop-engineering-workbuddy-install.json');
  if (!await exists(manifestFile)) throw new Error('WorkBuddy integration manifest not found; refusing unmanaged removal.');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  if (manifest.platform !== 'workbuddy') throw new Error(`Manifest ${path.relative(args.root, manifestFile)} is not a WorkBuddy install manifest.`);
  // The manifest lives in the workspace, so the paths it records are not
  // trusted: each kind maps to where the installer writes it.
  const queue = String(manifest.queue ?? '');
  if (!/^[a-zA-Z0-9._-]+$/.test(queue)) throw new Error('The install manifest records an invalid queue; refusing.');
  const os = manifest.os ?? 'darwin';
  if (!PLATFORMS.includes(os)) throw new Error('The install manifest records an unsupported platform; refusing.');
  const expected = workbuddyFiles(args.root, queue, os);
  const removable = new Set(['queueConfig', 'dispatcher', 'wrapper', 'launcher']);
  const files = [];
  for (const entry of manifest.files || []) {
    if (!removable.has(entry.kind) || !expected[entry.kind]) throw new Error(`The install manifest lists an unknown file kind ${JSON.stringify(entry.kind)}; refusing.`);
    const file = expected[entry.kind];
    const present = await exists(file);
    const current = present ? decodeGeneratedFile(await readFile(file)) : '';
    files.push({ kind: entry.kind, path: file, present, clean: present && sha256(current) === entry.sha256 });
  }
  // The scheduled job's name and file are recomputed from the workspace and
  // queue; only the recorded hash comes from the manifest. The scheduler tool
  // is never taken from the manifest.
  const job = scheduledJob({ platform: os, root: args.root, queue, schedulerBin: args.schedulerBin ?? defaultSchedulerBin(os) });
  const jobPresent = await exists(job.file);
  const jobClean = jobPresent && sha256(await readFile(job.file)) === manifest.scheduler?.sha256;
  const scheduler = { kind: job.kind, id: job.id, path: job.file, present: jobPresent, clean: jobClean };
  const relative = (file) => path.isAbsolute(path.relative(args.root, file)) || path.relative(args.root, file).startsWith('..') ? file : path.relative(args.root, file);
  const modified = [...files, scheduler].filter((item) => item.present && !item.clean).map((item) => relative(item.path));
  const retained = [`runtime/loops/${queue}`, 'configs/loops/workspace-health.json'];
  const sharedQueue = await sharedQueueAdvice({ root: args.root, platform: 'workbuddy', queue });
  // Only a copy this package wrote is removed; any other file is the user's.
  const skillFile = userSkillFile();
  const skillText = await readFile(skillFile, 'utf8').catch(() => null);
  const userSkill = { path: skillFile, present: skillText !== null, managed: Boolean(skillText?.includes(SKILL_MARKER)), remove: args.removeUserSkill && Boolean(skillText?.includes(SKILL_MARKER)) };
  const userSkillNote = userSkill.remove
    ? `The user-level skill ${skillFile} is removed: WorkBuddy no longer offers Loop Engineering in any workspace.`
    : userSkill.present ? `The user-level skill ${skillFile} is kept: it serves every WorkBuddy workspace. Add --remove-user-skill to remove it${userSkill.managed ? '' : ' (it was not written by this package and is never removed)'}.` : null;
  const scheduledTask = 'If you created a WorkBuddy scheduled task for this workspace with an earlier version, delete it in WorkBuddy.';
  const plan = {
    version: 1, platform: 'workbuddy', action: args.action, readOnly: args.action === 'uninstall-plan', installStatus: manifest.status ?? 'installed', queue,
    files: files.map((item) => ({ ...item, path: relative(item.path) })), modified, retained, ready: modified.length === 0, scheduledTask, userSkill, scheduler,
    ...(sharedQueue ? { sharedQueue } : {})
  };
  if (args.action === 'uninstall') {
    if (!plan.ready) throw new Error(`Refusing uninstall because managed content changed: ${modified.join(', ')}${sharedQueue ? `. ${sharedQueue}` : ''}`);
    // Unload first, so no tick starts while the files go away, then stop a
    // tick that is still running its worker (unloading alone does not).
    if (job.stop) await run(job.stop[0], job.stop.slice(1));
    await run(job.unload[0], job.unload.slice(1));
    await stopQueueRunner(args.root, queue);
    if (jobPresent) await rm(job.file, { force: true });
    for (const item of files) if (item.present && item.clean) await rm(item.path, { force: true });
    if (userSkill.remove) { await rm(skillFile, { force: true }); await rmdir(path.dirname(skillFile)).catch(() => {}); }
    await rm(manifestFile, { force: true });
    plan.status = 'uninstalled'; plan.readOnly = false;
  } else plan.status = plan.ready ? 'ready' : 'review_required';
  console.log(args.json ? JSON.stringify(plan, null, 2) : `WorkBuddy integration ${args.action}: ${plan.status}\nremoves: ${[...files, scheduler].filter((item) => item.present).map((item) => relative(item.path)).join(', ') || 'none'}\nmodified: ${modified.join(', ') || 'none'}\nretained: ${retained.join(', ')}\nnote: ${scheduledTask}${userSkillNote ? `\nnote: ${userSkillNote}` : ''}${sharedQueue ? `\nwarning: ${sharedQueue}` : ''}`);
}
main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
