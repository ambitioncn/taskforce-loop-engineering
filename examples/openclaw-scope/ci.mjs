// Exercise the installed CLI and generated entry in a disposable home.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const target = process.argv[2];
const candidate = target === 'candidate';
const release = target === 'release';
const archive = process.argv[3];
if (release && !archive?.endsWith('.tgz')) throw Error('Specify the release .tgz file');
// A release may target an older checkout. Run the workflow's verifier
// against the requested working tree, even if its own ci.mjs predates release.
const checkout = release ? pathToFileURL(process.cwd() + path.sep) : new URL('../../', import.meta.url);
const version = candidate || release ? JSON.parse(readFileSync(new URL('package.json', checkout), 'utf8')).version : target;
const scope = 'examples/openclaw-scope/scripts/loop-scope/';
const pinFile = new URL(scope + 'pins.json', checkout);
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');

// v0.16.41 embedded its CLI, core and progress pins in installation.mjs.
// Require that exact verifier in both trees. A version string alone cannot
// opt a development build out of the separate taskRisk pin.
const embeddedHash = '552776907dade86ca08e090bfd6456c594dd7afc0c9c89ddceab6120aff36824';
const legacy = release && version === '0.16.41' && !existsSync(pinFile);
function checkEmbedded(root) {
  if (digest(new URL(scope + 'installation.mjs', root)) !== embeddedHash ||
      existsSync(new URL(scope + 'pins.json', root)) || existsSync(new URL('lib/task-risk.mjs', root)))
    throw Error('Unexpected legacy release layout');
}
if (legacy) checkEmbedded(checkout);
const released = legacy ? null : JSON.parse(readFileSync(pinFile, 'utf8'));
if (!candidate && !release && !Object.hasOwn(released, target)) throw Error('Specify a pinned version, candidate or release');

// Checkouts with the core adapter pin every runtime module, so a release from
// one may not fall back to the earlier entry with a few named files.
const everyModule = (candidate || release) && existsSync(new URL(scope + 'adapter.mjs', checkout));
const runtimePins = everyModule && (await import(new URL(scope + 'installation.mjs', checkout))).runtimePins;
// Only a disposable candidate copy may replace published pins.
const localPins = everyModule ? { files: runtimePins(fileURLToPath(checkout)) } : (candidate || release) && !legacy && {
  core: digest(new URL('lib/core.mjs', checkout)),
  cli: digest(new URL('bin/loop-engineering.mjs', checkout)),
  taskRisk: digest(new URL('lib/task-risk.mjs', checkout))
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
  }
  if (legacy) {
    checkEmbedded(pathToFileURL(pkg + path.sep));
  } else if (candidate || release) {
    const shipped = JSON.parse(readFileSync(path.join(source, 'loop-scope/pins.json'), 'utf8'));
    if (JSON.stringify(shipped) !== JSON.stringify(released)) throw Error('Packaged release pins differ from checkout');
    if (release) {
      // No temporary pins for publication.
      const expected = localPins.files ?? localPins;
      const pinned = (localPins.files ? shipped[version]?.files : shipped[version]) ?? {};
      for (const name of new Set([...Object.keys(expected), ...Object.keys(pinned)])) {
        if (pinned[name] !== expected[name]) throw Error('Missing or stale release pin for ' + version + ': ' + name);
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
  for (const suite of ['adapter', 'isolated', 'offline', 'revision', 'review-stage']) {
    // A replayed older release predates these suites. Decide from its checkout,
    // so a new release that fails to pack one still stops here.
    if (release && !existsSync(new URL(scope + suite + '-test.mjs', checkout))) continue;
    run(cwd, 'scripts/loop-scope/' + suite + '-test.mjs');
  }
  run(cwd, '--test', 'scripts/loop-scope/regression-test.mjs');
  run(cwd, 'scripts/loop-scope/test.mjs');
  console.log('OpenClaw scope compatibility passed on', target);
} finally {
  rmSync(home, { recursive: true, force: true });
}
