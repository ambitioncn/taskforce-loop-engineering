// Exercise the installed CLI and generated entry in a disposable home.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const target = process.argv[2];
const candidate = target === 'candidate';
const release = target === 'release';
const archive = process.argv[3];
if (release && !archive?.endsWith('.tgz')) throw Error('Specify the release .tgz file');
const checkout = new URL('../../', import.meta.url);
const released = JSON.parse(readFileSync(new URL('./scripts/loop-scope/pins.json', import.meta.url), 'utf8'));
if (!candidate && !release && !Object.hasOwn(released, target)) throw Error('Specify a pinned version, candidate or release');
const version = candidate || release ? JSON.parse(readFileSync(new URL('package.json', checkout), 'utf8')).version : target;

// Pin the candidate to the checkout before packing. Only the disposable example
// copy receives these values. Published versions always use the shipped pins.
const digest = name => createHash('sha256').update(readFileSync(new URL(name, checkout))).digest('hex');
const localPins = (candidate || release) && {
  core: digest('lib/core.mjs'), cli: digest('bin/loop-engineering.mjs'), taskRisk: digest('lib/task-risk.mjs')
};
const home = mkdtempSync(path.join(tmpdir(), 'scope-ci-'));
const prefix = path.join(home, version === '0.16.38' ? '.npm-global' : 'npm prefix');
const pkg = path.join(prefix, 'lib/node_modules/taskforce-loop-engineering');
const env = { HOME: home, PATH: process.env.PATH, TMPDIR: home };
if (version !== '0.16.38') env.LOOP_SCOPE_NPM_PREFIX = prefix;
const run = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, env, stdio: 'inherit' });

try {
  let source = fileURLToPath(new URL('./scripts/', import.meta.url));
  let spec = 'taskforce-loop-engineering@' + version;
  if (candidate) {
    const [pack] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', home],
      { cwd: checkout, encoding: 'utf8' }));
    if (pack.version !== version) throw Error('Wrong candidate version: ' + pack.version);
    spec = path.join(home, pack.filename);
  } else if (release) {
    spec = path.resolve(archive);
  }
  execFileSync('npm', ['install', '--global', '--prefix', prefix, '--ignore-scripts', '--no-audit',
    '--no-fund', spec], { stdio: 'inherit' });
  const meta = JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8'));
  if (meta.name !== 'taskforce-loop-engineering' || meta.version !== version) throw Error('Unexpected installation');
  if (candidate || release) {
    source = path.join(pkg, 'examples/openclaw-scope/scripts');
    const shipped = JSON.parse(readFileSync(path.join(source, 'loop-scope/pins.json'), 'utf8'));
    if (JSON.stringify(shipped) !== JSON.stringify(released)) throw Error('Packaged release pins differ from checkout');
    if (release) {
      // No temporary pins for publication. Also require the new risk module,
      // which did not exist in the older releases supported by the example.
      for (const [name, hash] of Object.entries(localPins)) {
        if (shipped[version]?.[name] !== hash) throw Error('Missing or stale release pin for ' + version + ': ' + name);
      }
    }
  }
  const mock = path.join(home, 'mock-openclaw');
  writeFileSync(mock, '#!/bin/sh\ncase "$1" in agents) echo \'[{"id":"main"}]\';; *) echo "{}";; esac\n',
    { mode: 0o755 });
  for (const lang of ['en', 'zh']) {
    const root = path.join(home, lang);
    env.XDG_CONFIG_HOME = path.join(home, 'config-' + lang);
    mkdirSync(root);
    run(root, path.join(pkg, 'scripts/openclaw-install.mjs'), '--root', root, '--queue', 'agent-tasks',
      '--openclaw-bin', mock, '--systemctl-bin', '/bin/true', '--language', lang, '--confirm-install', '--json');
    cpSync(path.join(source, 'loop-scope'), path.join(root, 'scripts/loop-scope'), { recursive: true });
    if (candidate) {
      writeFileSync(path.join(root, 'scripts/loop-scope/pins.json'), JSON.stringify({ [version]: localPins }));
    }
    cpSync(path.join(source, 'loops/observe-scope.mjs'), path.join(root, 'scripts/loops/observe-scope.mjs'));
    // npm may strip executable bits from non-bin files in example directories.
    chmodSync(path.join(root, 'scripts/loop-scope/bin/loop-engineering'), 0o755);
    run(root, 'scripts/loops/openclaw-loop-gate.mjs', '--self-test');
    run(root, 'scripts/loop-scope/install.mjs', '--apply');
  }
  const cwd = path.join(home, 'en');
  const shim = path.join(home, 'bin');
  mkdirSync(shim);
  symlinkSync(path.join(cwd, 'scripts/loop-scope/bin/loop-engineering'), path.join(shim, 'loop-engineering'));
  env.PATH = shim + path.delimiter + env.PATH;
  run(cwd, 'scripts/loop-scope/doctor-test.mjs');
  run(cwd, '--test', 'scripts/loop-scope/regression-test.mjs');
  run(cwd, 'scripts/loop-scope/test.mjs');
  console.log('OpenClaw scope compatibility passed on', target);
} finally {
  rmSync(home, { recursive: true, force: true });
}
