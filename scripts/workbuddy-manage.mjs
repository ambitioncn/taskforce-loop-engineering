#!/usr/bin/env node
// Plan-first, hash-audited removal of a WorkBuddy integration installed by
// loop-engineering-workbuddy-install. It removes only the files the install
// manifest records and that are unchanged, keeps queue runtime and evidence,
// and reminds the operator to delete the WorkBuddy scheduled task, which
// lives in WorkBuddy and is not touched here. The user-level skill serves every
// workspace, so it is removed only with --remove-user-skill.
import { createHash } from 'node:crypto';
import { access, readFile, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { sharedQueueAdvice } from './install-shared.mjs';
import { SKILL_MARKER, userSkillFile, workbuddyFiles } from './workbuddy-sources.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
async function exists(file) { try { await access(file); return true; } catch { return false; } }
function parseArgs(argv) {
  const out = { root: process.cwd(), action: 'uninstall-plan', json: false, confirm: false, removeUserSkill: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') { const next = argv[++i]; if (next === undefined || next.startsWith('--')) throw new Error('Missing value for --root'); out.root = path.resolve(next); }
    else if (arg === '--action') { const next = argv[++i]; if (next === undefined || next.startsWith('--')) throw new Error('Missing value for --action'); out.action = next; }
    else if (arg === '--confirm-uninstall') out.confirm = true;
    else if (arg === '--remove-user-skill') out.removeUserSkill = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log('Usage: loop-engineering-workbuddy-manage --action uninstall-plan|uninstall [--root workspace] [--confirm-uninstall] [--remove-user-skill] [--json]\nUpgrade by rerunning loop-engineering-workbuddy-install with --confirm-install --force.'); return; }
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
  const expected = workbuddyFiles(args.root, queue);
  const removable = new Set(['queueConfig', 'dispatcher', 'wrapper']);
  const files = [];
  for (const entry of manifest.files || []) {
    if (!removable.has(entry.kind)) throw new Error(`The install manifest lists an unknown file kind ${JSON.stringify(entry.kind)}; refusing.`);
    const file = expected[entry.kind];
    const present = await exists(file);
    const current = present ? await readFile(file, 'utf8') : '';
    files.push({ kind: entry.kind, path: file, present, clean: present && sha256(current) === entry.sha256 });
  }
  const relative = (file) => path.relative(args.root, file);
  const modified = files.filter((item) => item.present && !item.clean).map((item) => relative(item.path));
  const retained = [`runtime/loops/${queue}`, 'configs/loops/workspace-health.json'];
  const sharedQueue = await sharedQueueAdvice({ root: args.root, platform: 'workbuddy', queue });
  // Only a copy this package wrote is removed; any other file is the user's.
  const skillFile = userSkillFile();
  const skillText = await readFile(skillFile, 'utf8').catch(() => null);
  const userSkill = { path: skillFile, present: skillText !== null, managed: Boolean(skillText?.includes(SKILL_MARKER)), remove: args.removeUserSkill && Boolean(skillText?.includes(SKILL_MARKER)) };
  const userSkillNote = userSkill.remove
    ? `The user-level skill ${skillFile} is removed: WorkBuddy no longer offers Loop Engineering in any workspace.`
    : userSkill.present ? `The user-level skill ${skillFile} is kept: it serves every WorkBuddy workspace. Add --remove-user-skill to remove it${userSkill.managed ? '' : ' (it was not written by this package and is never removed)'}.` : null;
  const scheduledTask = 'Delete the WorkBuddy scheduled task that runs `node scripts/loops/workbuddy-loop.mjs scheduler-tick` in WorkBuddy; it lives in WorkBuddy and is not removed here.';
  const plan = {
    version: 1, platform: 'workbuddy', action: args.action, readOnly: args.action === 'uninstall-plan', installStatus: manifest.status ?? 'installed', queue,
    files: files.map((item) => ({ ...item, path: relative(item.path) })), modified, retained, ready: modified.length === 0, scheduledTask, userSkill,
    ...(sharedQueue ? { sharedQueue } : {})
  };
  if (args.action === 'uninstall') {
    if (!plan.ready) throw new Error(`Refusing uninstall because managed content changed: ${modified.join(', ')}${sharedQueue ? `. ${sharedQueue}` : ''}`);
    for (const item of files) if (item.present && item.clean) await rm(item.path, { force: true });
    if (userSkill.remove) { await rm(skillFile, { force: true }); await rmdir(path.dirname(skillFile)).catch(() => {}); }
    await rm(manifestFile, { force: true });
    plan.status = 'uninstalled'; plan.readOnly = false;
  } else plan.status = plan.ready ? 'ready' : 'review_required';
  console.log(args.json ? JSON.stringify(plan, null, 2) : `WorkBuddy integration ${args.action}: ${plan.status}\nremoves: ${files.filter((item) => item.present).map((item) => relative(item.path)).join(', ') || 'none'}\nmodified: ${modified.join(', ') || 'none'}\nretained: ${retained.join(', ')}\nnote: ${scheduledTask}${userSkillNote ? `\nnote: ${userSkillNote}` : ''}${sharedQueue ? `\nwarning: ${sharedQueue}` : ''}`);
}
main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
