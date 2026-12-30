// Shared output helpers and the package manifest.
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { PACKAGE_ROOT, safeRelativePath } from '../core.mjs';

export function printProgressEvent(event) {
  const prefix = `[${event.phase}] ${event.status}`;
  const detail = event.message ? ` - ${event.message}` : '';
  console.error(`${prefix}${detail}`);
}

export async function fileExists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export function formatDurationApprox(ms) {
  if (!Number.isFinite(ms)) return 'n/a';
  if (ms < 1000) return `${ms}ms`;
  const units = [
    ['d', 24 * 60 * 60 * 1000],
    ['h', 60 * 60 * 1000],
    ['m', 60 * 1000],
    ['s', 1000]
  ];
  for (const [unit, size] of units) {
    if (ms >= size) return `${Math.round(ms / size)}${unit}`;
  }
  return `${ms}ms`;
}

export function sanitizeRevisionPlanFileSegment(value) {
  return (String(value ?? 'revision-plan')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96)) || 'revision-plan';
}

export async function readWorkspaceJson(root, rel, label) {
  const file = path.resolve(root, safeRelativePath(rel, label));
  return {
    file: path.relative(root, file),
    data: JSON.parse(await readFile(file, 'utf8'))
  };
}

export async function readWorkspaceJsonMaybe(root, rel, label) {
  if (!rel) return { file: null, readable: false, data: null, error: 'missing path' };
  const file = path.resolve(root, safeRelativePath(rel, label));
  try {
    return {
      file: path.relative(root, file),
      readable: true,
      data: JSON.parse(await readFile(file, 'utf8')),
      error: null
    };
  } catch (error) {
    return {
      file: path.relative(root, file),
      readable: false,
      data: null,
      error: error.message
    };
  }
}

export function markdownTableCell(value) {
  return String(value ?? '')
    .replaceAll('|', '\\|')
    .replaceAll('\n', '<br>');
}

export function displayPath(root, file) {
  const relative = path.relative(root, file);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative;
  return file;
}

export function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

// The generated workflow runs in the consumer's repository, where this
// package's source tree is not checked out: pin the published package that
// generated it (same pinned-version policy as the skill docs).
export const PACKAGE_MANIFEST = JSON.parse(await readFile(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));

export function commandLine(parts) {
  return parts.filter(Boolean).join(' ');
}

export function summarizeRevisionCiJsonArtifact(artifact, expectedMode, expectedQueue) {
  const data = artifact.data;
  return {
    file: artifact.file,
    configured: Boolean(artifact.file),
    found: artifact.readable,
    readable: artifact.readable,
    mode: data?.mode ?? null,
    modeMatches: artifact.readable ? data?.mode === expectedMode : false,
    queue: data?.queue ?? null,
    queueMatches: artifact.readable ? data?.queue === expectedQueue : false,
    generatedAt: data?.generatedAt ?? null,
    error: artifact.error
  };
}

async function readRevisionCiJsonArtifact(root, rel, label, expectedMode, expectedQueue) {
  const artifact = await readWorkspaceJsonMaybe(root, rel, label);
  return summarizeRevisionCiJsonArtifact(artifact, expectedMode, expectedQueue);
}

export function indent(value) {
  return String(value).split('\n').filter(Boolean).map((line) => `    ${line}`).join('\n');
}
