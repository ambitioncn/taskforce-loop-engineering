import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { dispatcherSource as hermes } from './hermes-sources.mjs';
import { contextWorkerInstructions } from '../lib/context-budget.mjs';
const source = await readFile(new URL('./openclaw-install.mjs', import.meta.url), 'utf8');
const start = source.indexOf('function dispatcherSource(');
const end = source.indexOf('\nfunction ', start + 1);
const factory = source.slice(start, end).replaceAll('import.meta.url', JSON.stringify(import.meta.url.replace('shared-worker-prompt-self-test.mjs', 'openclaw-install.mjs')));
const openclaw = vm.runInNewContext('(' + factory + ')', { URL, JSON });
for (const language of ['en', 'zh']) {
  for (const generated of [openclaw({ language, workerAgent: 'worker', openclawBin: 'openclaw' }), hermes({ language, hermesBin: 'hermes' })]) {
    assert.match(generated, /contextWorkerInstructions\(\)/);
    // Evaluate the actual generated prompt expression without spawning a worker.
    const a = generated.indexOf('const prompt = [');
    const b = generated.indexOf("].join('\\n');", a);
    const expression = generated.slice(a + 'const prompt = '.length, b + "].join('\\n')".length);
    const rendered = vm.runInNewContext(expression, { task: { id: 'fixture', body: 'fixture' }, process: { env: {} }, Buffer, contextWorkerInstructions });
    assert.match(rendered, /Publish exactly one final checkpoint per dispatch/);
    assert.match(rendered, /node "\$LOOP_CHECKPOINT_PUBLISH_CLI" FILE "\$LOOP_CHECKPOINT_REVISION" "\$LOOP_CHECKPOINT_GENERATION" "\$LOOP_CHECKPOINT_ATTEMPT" "\$LOOP_CHECKPOINT_ID" INPUT_JSON/);
    assert.match(rendered, /LOOP_ATTEMPT remains handoff schema attempt metadata/);
    assert.doesNotMatch(rendered, /checkpoint after each verified sub-step|Save a checkpoint at natural boundaries/);
  }
}
console.log('shared rendered worker prompts: 4 passed');
