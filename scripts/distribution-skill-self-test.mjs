import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';

const distributedSkillUrl = new URL('../skills/taskforce-loop-engineering/SKILL.md', import.meta.url);
const workspaceSkillUrl = new URL('../../../skills/taskforce-loop-engineering/SKILL.md', import.meta.url);
const skill = await readFile(distributedSkillUrl, 'utf8');

for (const forbidden of ['ironman-task-runner', 'ironman-task-runner.mjs']) {
  assert.equal(skill.includes(forbidden), false, `distributed skill contains local dispatcher reference: ${forbidden}`);
}

for (const required of ['agent-tasks', 'scripts/loops/openclaw-loop.mjs', 'scripts/loops/openclaw-loop-gate.mjs', 'configs/loops/queues/', 'feishu_signature_unverified', 'ignored_untrusted_chat', 'Dashboard and chat']) {
  assert.equal(skill.includes(required), true, `distributed skill is missing generic integration guidance: ${required}`);
}

// Install commands in user-facing docs must pin the exact package version, so
// an agent following them runs the reviewed release, not whatever npm serves.
const { name: packageName, version: packageVersion } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const escapedName = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const installDocs = {
  'skills/taskforce-loop-engineering/SKILL.md': skill,
  'skills/taskforce-loop-engineering/references/npm-package.md': await readFile(new URL('../skills/taskforce-loop-engineering/references/npm-package.md', import.meta.url), 'utf8'),
  'README.md': await readFile(new URL('../README.md', import.meta.url), 'utf8'),
};
const installPattern = new RegExp(`(?:npm (?:install|i) (?:-g|--global)|npx(?: -y| --yes)? -p) ${escapedName}(@\\S*)?`, 'g');
for (const [file, text] of Object.entries(installDocs)) {
  for (const match of text.matchAll(installPattern)) {
    assert.equal(match[1], `@${packageVersion}`, `${file}: "${match[0]}" must pin ${packageName}@${packageVersion} (package.json version)`);
  }
}
assert.ok([...skill.matchAll(installPattern)].length >= 2, 'distributed skill must keep its pinned npm and npx install commands');
for (const required of [`${packageName}@${packageVersion} loop-engineering --help`, `git clone --branch v${packageVersion} `, `tree/v${packageVersion}`, `\`${packageVersion}\``]) {
  assert.equal(skill.includes(required), true, `distributed skill must reference version ${packageVersion}: ${required}`);
}

try {
  await access(workspaceSkillUrl);
  const workspaceSkill = await readFile(workspaceSkillUrl, 'utf8');
  assert.equal(workspaceSkill, skill, 'workspace taskforce-loop-engineering skill drifted from the distributed skill');
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}

console.log('distribution skill self-test passed');
