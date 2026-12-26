// Exercise the npm tarball and the exact directory submitted to ClawHub.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const read = file => readFileSync(file, 'utf8');
const { name, version } = JSON.parse(read('package.json'));
const skill = 'skills/' + name;
const temp = mkdtempSync(path.join(tmpdir(), 'skill-check-'));
const repository = 'https://github.com/ambitioncn/taskforce-loop-engineering';

function verifyDocs(pkg) {
  const files = new Map();
  for (const entry of readdirSync(skill, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const source = path.join(entry.parentPath, entry.name);
    assert.ok(entry.isFile() && source.endsWith('.md'), 'Unexpected Skill payload: ' + source);
    const body = read(source);
    assert.equal(read(path.join(pkg, source)), body, 'Packed Skill differs: ' + source);
    files.set(path.relative(skill, source), body);
  }
  assert.deepEqual(readdirSync(path.join(pkg, skill), { recursive: true }).sort(),
    readdirSync(skill, { recursive: true }).sort());
  const guide = files.get('references/security.md');
  for (const term of ['--confirm-install', 'explicit user', 'npm audit signatures', 'dist.integrity',
    '127.0.0.1', 'LaunchAgent', '--enable-linger', '--confirm-uninstall', name + '@' + version])
    assert.ok(guide.includes(term), 'Missing security guidance: ' + term);
  for (const pin of [repository + '/releases/tag/v' + version, name + '-' + version + '.tgz',
    'https://www.npmjs.com/package/' + name + '/v/' + version])
    assert.ok(guide.includes(pin), 'Missing release reference: ' + pin);
  assert.match(files.get('SKILL.md'), /\]\(references\/security\.md\)/);

  // Resolve inline links inside the Skill bundle, independently of repository files.
  const tag = repository + '/blob/v' + version + '/';
  for (const [file, body] of files) {
    for (const [, href] of body.matchAll(/\]\(([^)]+)\)/g)) {
      if (href.startsWith(repository + '/blob/')) {
        assert.ok(href.startsWith(tag), 'Unpinned source: ' + href);
        const target = decodeURIComponent(href.slice(tag.length).split('#')[0]);
        assert.ok(!path.isAbsolute(target) && !target.split('/').includes('..'), href);
        read(target);
      }
      if (href.startsWith('https://')) continue;
      const [relative, anchor] = decodeURIComponent(href).split('#');
      const dest = relative ? path.join(path.dirname(file), relative) : file;
      assert.ok(!path.isAbsolute(relative) && files.has(dest), file + ' links outside Skill: ' + href);
      if (anchor) {
        const headings = [...files.get(dest).matchAll(/^#+ (.+)$/gm)];
        assert.ok(headings.some(([, h]) => h.toLowerCase().replace(/[^\w -]/g, '').replaceAll(' ', '-') === anchor),
          file + ' links to missing heading: ' + href);
      }
    }
    for (const [pin] of body.matchAll(/taskforce-loop-engineering@[^\s`'"]+/g))
      assert.equal(pin, name + '@' + version, 'Stale CLI pin in ' + file);
    for (const [, block] of body.matchAll(/```(?:bash|sh)\n([\s\S]*?)\n```/g)) {
      if (!block.includes('--confirm-install')) continue;
      const calls = block.match(/loop-engineering-(?:openclaw|hermes|workbuddy)-install\b/g);
      assert.equal(calls?.length, 1, 'Separate the plan from confirmed installation in ' + file);
    }
  }
  console.log('Matched', files.size, 'Skill files, links and security guidance');
}

function verifyConsent(pkg) {
  const meta = JSON.parse(read(path.join(pkg, 'package.json')));
  assert.equal(meta.name, name);
  assert.equal(meta.version, version);
  for (const hook of ['preinstall', 'install', 'postinstall']) assert.equal(meta.scripts?.[hook], undefined);
  const mock = path.join(temp, 'platform');
  writeFileSync(mock, '#!/bin/sh\ncase "$1" in agents) echo \'[{"id":"main"}]\';; *) echo "mock 1.0";; esac\n', { mode: 0o755 });
  const scheduler = path.join(temp, 'scheduler');
  writeFileSync(scheduler, '#!/bin/sh\ntouch "$HOME/scheduler-called"\nexit 1\n', { mode: 0o755 });
  const platforms = {
    openclaw: ['--openclaw-bin', mock, '--systemctl-bin', scheduler],
    hermes: ['--hermes-bin', mock, '--systemctl-bin', scheduler],
    workbuddy: ['--platform', 'darwin', '--codebuddy-bin', mock, '--scheduler-bin', scheduler]
  };
  for (const [platform, args] of Object.entries(platforms)) {
    const home = path.join(temp, platform);
    mkdirSync(home);
    const bin = path.join(pkg, meta.bin['loop-engineering-' + platform + '-install']);
    const plan = JSON.parse(execFileSync(process.execPath, [bin, '--json', '--root', home, ...args], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH, XDG_CONFIG_HOME: path.join(home, '.config') }
    }));
    assert.equal(plan.status, 'plan_only');
    assert.equal(plan.readOnly, true);
    assert.equal(plan.confirmationSummary.writesEnabled, false);
    assert.ok(plan.confirmationSummary.scheduler);
    assert.deepEqual(readdirSync(home), [], platform + ' wrote during planning');
    console.log(platform, 'plan only, no writes or scheduler activation');
  }
}

try {
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temp]));
  execFileSync('tar', ['-xzf', path.join(temp, pack.filename), '-C', temp]);
  const pkg = path.join(temp, 'package');
  verifyDocs(pkg);
  verifyConsent(pkg);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
