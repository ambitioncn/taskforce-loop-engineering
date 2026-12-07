#!/usr/bin/env node
// Temporary: run every self-test file named in the package check script on
// this platform, one at a time, and summarize which pass. Used to map what
// Windows support still needs; never fails the build.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const steps = pkg.scripts.check.split('&&').map((step) => step.trim()).filter((step) => /self-test\.mjs$/.test(step));
const results = [];
for (const step of steps) {
  const args = step.split(/\s+/).slice(1);
  const started = Date.now();
  const outcome = await new Promise((resolve) => {
    let output = '';
    const child = spawn(process.execPath, args, { env: { ...process.env, LOOP_SKIP_ISOLATION_TESTS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => { output += chunk; }); child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 300000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
  const file = args.at(-1);
  results.push({ file, code: outcome.code, seconds: Math.round((Date.now() - started) / 1000) });
  if (outcome.code !== 0) {
    console.log(`::group::FAIL ${file}`);
    console.log(outcome.output.split('\n').filter((line) => /not ok|Error|error:|expected|actual|ENOENT|EPERM|EBUSY|spawn/.test(line)).slice(0, 60).join('\n'));
    console.log('::endgroup::');
  }
}
console.log(results.map((r) => `${r.code === 0 ? 'PASS' : 'FAIL'} ${r.file} (${r.seconds}s)`).join('\n'));
console.log(`${results.filter((r) => r.code === 0).length}/${results.length} self-test files pass on ${process.platform}`);
