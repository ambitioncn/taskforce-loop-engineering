// Whether recorded verification counts as passed, and which files a task requires.
import path from 'node:path';
import { safeRelativePath } from './base.mjs';

// Extract only named file directives, not generic deliverables or examples
// of existing files. This is not an interpreter for arbitrary prose.
export function requestedFiles(request, sequence = 0) {
  const files = [];
  // An explicit unquoted path is the entire token, including punctuation.
  // Only prose has sentence delimiters. Quoted paths can contain spaces.
  const directive = /^[ \t]*required-file:[ \t]*([^\s"`“]\S*)|(?:\b(?:create|generate|write)\s+(?:(?:a|the)\s+)?(?:new\s+)?file\s+(?:named\s+)?|(?:创建|生成|新建|写入)\s*文件(?!夹|名为|系统|目录)\s*[:：]?\s*|^[ \t]*required-file:[ \t]*)(?:["`“]([^"`”\r\n]+)["`”]|([^\s"“”`，。；！？,;!?]+))/gimu;
  for (const match of String(request ?? '').matchAll(directive)) {
    if (/(?:\bnot|\bnever|不要|禁止|无需)\s*$/iu.test(request.slice(Math.max(0,match.index-15),match.index))) continue;
    const name = (match[1] ?? match[2] ?? match[3].replace(/\.$/, '')).trim();
    if (!name) continue;
    const tail = request.slice(match.index + match[0].length);
    const clause = /^[ \t]+containing\b/i.test(tail);
    const literal = clause ? /^[ \t]+containing[ \t]+([A-Za-z0-9_-]{1,128})[.]?[ \t]*(?:\r?\n|$)/i.exec(tail)?.[1] : null;
    const normalized = path.normalize(name);
    files.push({ name: normalized, literal, key: JSON.stringify([sequence, normalized, literal]) });
  }
  return files;
}

// Evidence is data, never a command. Inspect nested JSON summaries too.
function failedReceipt(value, depth = 0) {
  if (depth > 32) return true;
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, field]) => {
    if (/^(?:exit[_-]?(?:code|status)|return[_-]?code)$/i.test(key)) return field !== 0;
    if (/^(?:errors?|fail(?:ed|ing|ures?)?)$/i.test(key)) {
      return Array.isArray(field) ? field.length > 0 : ![0, '0', false, null, ''].includes(field);
    }
    if (/^(?:success|passed|ok)$/i.test(key) && field === false) return true;
    if (typeof field === 'string' && key !== 'command') return failedVerification(field, depth + 1);
    return typeof field === 'object' && failedReceipt(field, depth + 1);
  });
}

// A colon immediately followed by a count belongs to that field. A
// "Tests:" prefix before a count-first list instead introduces the list.
// Never pair the final number of one line with the label on the next.
const verificationLabel = /pass(?:ed|ing)?|tests|skip(?:ped)?|warnings?|fail(?:ed|ing|ures?)?|errors?/.source;
const verificationCounter = new RegExp(String.raw`\b(?:(\d+|no)[ \t]+(${verificationLabel})|(${verificationLabel})[ \t]+(\d+))\b`, 'gi');
function failedCounters(text) {
  let failed = false;
  function consume(label, value) {
    if (/^(?:fail|error)/i.test(label) && !/^(?:0+|no)$/i.test(value)) failed = true;
    return ' ';
  }
  const rest = text.replace(/(?:^|\s)--fail(?=\s|$)/gi, ' ')
    .replace(/\btests[ \t]*:[ \t]*(?=\d+[ \t]+(?:passed|passing|skipped|failed|failing|failures?|errors?)\b(?![ \t]*[:=]))/gi, '')
    .replace(/\b(?:exit(?:ed)?(?:[ \t]+with)?(?:[ _-]*(?:code|status))?|return code)["']?[ \t]*[:=]?[ \t]*0+\b/gi, ' ')
    // Consume negated fields before stripping the positive counters.
    .replace(/\bnot[ \t]+passed[ \t]*[:=][ \t]*(\d+)\b/gi, (_, value) => consume('failed', value))
    .replace(/\b(?:pass(?:ed|ing)?|tests|skip(?:ped)?|warnings?)[ \t]*[:=][ \t]*\d+\b/gi, ' ')
    .replace(/\b(fail(?:ed|ing|ures?)?|errors?)[ \t]*[:=][ \t]*(\d+)\b/gi,
      (_, label, value) => consume(label, value))
    .replace(verificationCounter, (pair, count, label, heading, total) =>
      /^(?:fail|error)/i.test(label ?? heading) ? consume(label ?? heading, count ?? total) : pair);
  return failed || /\b(?:fail(?:ed|ing|ures?)?|not passed)\b|(?:^|[:;\s])error(?=$|[:;\s])|(?:测试|验证|检查|构建)失败|未通过/iu.test(rest);
}

function failedVerification(text, depth = 0) {
  if (depth > 32) return true;
  const start = text.search(/[\[{]/);
  if (start !== -1) {
    let receipt;
    try { receipt = JSON.parse(text.slice(start)); } catch { /* ordinary CLI output */ }
    if (receipt) return failedReceipt(receipt, depth) || failedVerification(text.slice(0, start), depth);
  }
  // A TAP result can be the entire receipt, without a summary. Directives
  // marking an expected failure or a skipped test do not fail the suite.
  if (text.split(/\r?\n/).some(line => /^[ \t]*not[ \t]+ok\b/i.test(line) &&
      !/[ \t]#[ \t]*(?:TODO|SKIP)\b/i.test(line))) return true;
  // Check exit codes before normalizing adjacent counters.
  if (/\b(?:exit(?:ed)?(?:\s+with)?(?:[ _-]*(?:code|status))?|return code)["']?\s*[:=]?\s*[+-]?0*[1-9]\d*\b|退出码\s*[:：]?\s*[+-]?0*[1-9]\d*/iu.test(text)) return true;
  // The same result within a line, up to the next one. "not ok 0" is a count.
  for (const [result] of text.matchAll(/(?:[;；][ \t]*not[ \t]+ok\b(?![ \t]*[:=]?[ \t]*0+\b)|[,，][ \t]*not[ \t]+ok[ \t]+0*[1-9])[^\r\n;；]*/gi)) {
    if (!/[ \t]#[ \t]*(?:TODO|SKIP)\b/i.test(result)) return true;
  }
  // "fail closed" is a safety behavior, not a failure. Only in a summary where
  // everything passed, and never after a count ("2 tests fail closed").
  const summary = text.replace(/\b([1-9]\d*)\/\1\b[^\r\n]*/g, line =>
    line.replace(/(?<!\d[ \t]+)\b([a-z]+)[ \t]+fail[ \t]+closed(?=[;,.]|$)/gi, '$1 deny-by-default'));
  return failedCounters(summary);
}

export function validVerification(value) {
  const text = v => typeof v === 'string' && v.trim().length > 0;
  return Array.isArray(value) && value.length > 0 && value.every(item => {
    if (text(item)) return !failedVerification(item);
    // Existing adapter receipts use command/outcome or observation/result.
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const subjects = ['command', 'observation'].filter(key => Object.hasOwn(item, key));
    const results = ['outcome', 'result'].filter(key => Object.hasOwn(item, key));
    return subjects.length === 1 && text(item[subjects[0]]) && results.length === 1 &&
      !failedReceipt(item) &&
      ['passed', 'accepted'].includes(item[results[0]]);
  });
}

export function resolveWorktreePath(root, recordedPath) {
  if (typeof recordedPath !== 'string' || !recordedPath.trim()) {
    throw new Error('Code worktree artifact is missing worktree.path.');
  }
  const full = path.isAbsolute(recordedPath)
    ? path.resolve(recordedPath)
    : path.resolve(root, safeRelativePath(recordedPath, 'worktree path'));
  const rel = path.relative(root, full);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Unsafe worktree path outside root: ${recordedPath}`);
  }
  return full;
}
