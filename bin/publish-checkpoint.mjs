#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { publishCheckpointFile } from '../lib/checkpoint-transaction.mjs';
try {
  const [file, revision, generation, attempt, checkpointId, input] = process.argv.slice(2);
  if (!input) throw new Error('Usage: publish-checkpoint FILE REVISION GENERATION ATTEMPT CHECKPOINT_ID INPUT_JSON');
  const checkpoint = JSON.parse(await readFile(input, 'utf8'));
  const state = await publishCheckpointFile(file, { revision, generation: Number(generation), attempt: Number(attempt), checkpointId }, checkpoint);
  process.stdout.write(JSON.stringify({ revision: state.revision }) + '\n');
} catch (error) { console.error(error.message); process.exitCode = 1; }
