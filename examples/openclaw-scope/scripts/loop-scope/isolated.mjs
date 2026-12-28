import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as native from './router.mjs';
export * from './router.mjs';
const root = process.cwd(),
  read = (f) => {
    const s = fs.lstatSync(f);
    if (
      !s.isFile() ||
      s.uid !== process.getuid() ||
      s.mode & 0o022 ||
      fs.realpathSync(f) !== path.resolve(f)
    )
      throw Error('unsafe registry ' + f);
    return JSON.parse(fs.readFileSync(f));
  };
const check = (ok, msg) => {
  if (!ok) throw Error(msg);
};
function records() {
  if (!fs.existsSync('configs/isolated-projects.json')) return [];
  const seen = new Set();
  return Object.entries(read('configs/isolated-projects.json')).map(
    ([name, { dir, head, specHash, fixtureHash }]) => {
      const q = native.key(dir);
      check(
        /^[a-z0-9][a-z0-9_-]*$/.test(name) &&
          /^[a-f0-9]{40}$/.test(head) &&
          !seen.has(q) &&
          native.scope(q) === dir,
        'invalid registry',
      );
      seen.add(q);
      const file = 'configs/loops/projects/' + name + '.json',
        raw = fs.readFileSync(file);
      check(
        fs.realpathSync(file) === path.resolve(file) &&
          createHash('sha256').update(raw).digest('hex') === specHash,
        'project policy drift',
      );
      const spec = JSON.parse(raw),
        backlog = spec.backlogSource;
      check(
        path.dirname(backlog) ===
          'runtime/loops/projects/' + name + '/backlog' &&
          fs.realpathSync(backlog) === path.resolve(backlog),
        'invalid backlog path',
      );
      check(
        spec.project === name &&
          spec.itemReview === 'required' &&
          spec.queues.length === 1 &&
          spec.queues[0].queue === q &&
          spec.queues[0].kind === 'code' &&
          spec.queues[0].autostart === true &&
          spec.checks.length === 1 &&
          spec.checks[0] === 'npm test',
        'invalid project policy',
      );
      if (fixtureHash !== undefined)
        check(
          typeof fixtureHash === 'string' && /^[a-f0-9]{64}$/.test(fixtureHash),
          'invalid fixture pin',
        );
      return {
        name,
        dir,
        head,
        q,
        backlog,
        specHash,
        ...(fixtureHash ? { fixtureHash } : {}),
      };
    },
  );
}
export const project = (q) => records().find((p) => p.q === q);
function resolve(m, relay) {
  const all = records(),
    dir = native.identify(m);
  const names = [
    ...m.matchAll(
      /(?:项目\s*|\bproject\s+|^\s*LOOP\s+(?:ITEM|CHANGE)\s+|\[project-(?:relay|scout):)([a-z0-9_-]+)/giu,
    ),
  ]
    .filter(
      (x) =>
        !/^project\s/i.test(x[0]) ||
        all.some((p) => p.name === x[1].toLowerCase()),
    )
    .map((x) => x[1].toLowerCase());
  const p = all.find((p) => names.includes(p.name) || dir === p.dir);
  const paths = [...m.matchAll(/projects\/([a-zA-Z0-9._-]+)/g)].map(
    (x) => 'projects/' + x[1],
  );
  if (relay && p)
    check(
      paths.every((x) => x === p.dir) && !m.includes('..') && !m.includes('\\'),
      'relay conflict',
    );
  if (m.includes('projects/') && !dir && !relay)
    throw Error('ambiguous or untrusted project path');
  if (p)
    check(
      names.every((n) => n === p.name) &&
        (!dir || dir === p.dir) &&
        (!m.includes('projects/') || dir === p.dir || relay),
      'project conflict',
    );
  return { dir: p?.dir ?? dir, p };
}
export const identify = (m) => resolve(m, false).dir;
export function choose(m, source, amend, relay) {
  if (/^\s*LOOP\s+[\w.-]+:[\w.-]+\s/i.test(m))
    return native.choose(m, source, amend, relay);
  const { p } = resolve(m, relay);
  if (!p) return native.choose(m, source, amend, relay);
  if (relay || /^\s*LOOP\s+(ITEM|CHANGE)\b/i.test(m)) return p.q;
  const msg = native.identify(m) ? m : m + ' ' + p.dir;
  check(native.identify(msg) === p.dir, 'ambiguous or untrusted project path');
  const q = native.choose(msg, source, amend, false);
  check(q === p.q, 'source binding conflict');
  return q;
}
export function config(q) {
  const p = project(q);
  if (!p) {
    const dir = native.scope(q);
    if (dir && fs.existsSync(dir + '/.git'))
      throw Error('missing isolation registration');
    return native.config(q);
  }
  const c = JSON.parse(fs.readFileSync(native.config(native.shared)));
  check(
    c.queue === native.shared &&
      c.workerRuntime === 'openclaw' &&
      c.dispatcher === 'node scripts/loops/openclaw-loop-dispatch.mjs' &&
      !c.progress &&
      !c.worktree &&
      /^\/[a-zA-Z0-9_./-]+$/.test(root),
    'shared policy drift',
  );
  const f = native.registry + '/' + q + '.config.json';
  native.atomic(f, {
    ...c,
    queue: q,
    dispatcher: 'node ' + root + '/scripts/loops/openclaw-loop-dispatch.mjs',
    worktree: {
      enabled: true,
      baseDir: native.base + q + '/worktrees',
      branchPrefix: 'loop/' + q,
      verifyCommands: [verification(p)],
      keepOnSuccess: true,
    },
  });
  return f;
}
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 30000 }).trim();
export function location(q, id) {
  return path.resolve(
    native.base,
    q,
    'worktrees',
    id.toLowerCase().slice(0, 80),
  );
}
export function binding(q, id, create = false) {
  const p = project(q);
  if (!p) return null;
  check(
    /^[\w][\w.-]*$/.test(id) &&
      !Object.keys(process.env).some(
        (k) =>
          !(
            k === 'GIT_CONFIG_PARAMETERS' &&
            process.env[k] === "'maintenance.auto=false' 'gc.auto=0'"
          ) &&
          /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG.*)$/.test(
            k,
          ),
      ),
    'unsafe git context',
  );
  const folder = path.resolve(native.base, q),
    file = path.join(folder, 'active', id + '.json'),
    st = fs.lstatSync(file);
  check(
    st.isFile() &&
      st.uid === process.getuid() &&
      !(st.mode & 2) &&
      fs.realpathSync(file) === file,
    'unsafe active task',
  );
  const t = JSON.parse(fs.readFileSync(file));
  check(
    t.id === id &&
      t.queue === q &&
      (t.projectId ?? t.itemReview?.project) === p.name &&
      (!t.itemReview || t.itemReview.project === p.name),
    'task project mismatch',
  );
  const item = t.backlogItemId ?? t.itemReview?.item;
  check(
    item &&
      (!t.itemReview || t.itemReview.item === item) &&
      JSON.parse(fs.readFileSync(p.backlog)).items.some(
        (i) =>
          i.id === item &&
          i.scope === 'local_only' &&
          i.externalActionsAllowed === false,
      ),
    'invalid backlog',
  );
  const repo = path.resolve(p.dir),
    base = path.join(folder, 'worktrees'),
    short = id.toLowerCase().slice(0, 80),
    work = path.join(base, short),
    branch = 'loop/' + q + '/' + short;
  check(
    id.length <= 80 &&
      git(repo, 'rev-parse', '--show-toplevel') === repo &&
      git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir') ===
        repo + '/.git' &&
      fs.realpathSync(repo + '/.git') === repo + '/.git' &&
      git(repo, 'rev-parse', 'HEAD') === p.head &&
      fs.realpathSync(folder) === folder,
    'repo baseline mismatch',
  );
  if (create && !fs.existsSync(base)) fs.mkdirSync(base, { mode: 0o700 });
  check(fs.realpathSync(base) === base, 'unsafe worktree base');
  if (create && !fs.existsSync(work))
    git(repo, 'worktree', 'add', '-b', branch, work, p.head);
  check(
    fs.realpathSync(work) === work &&
      git(work, 'rev-parse', '--show-toplevel') === work &&
      git(work, 'rev-parse', '--path-format=absolute', '--git-common-dir') ===
        repo + '/.git' &&
      git(work, 'branch', '--show-current') === branch &&
      git(work, 'rev-parse', 'HEAD') === p.head &&
      git(repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .includes('worktree ' + work),
    'worktree identity mismatch',
  );
  return { ...p, id, item, repo, work, branch };
}

export function verification(p) {
  if (!p.fixtureHash) return 'npm test';
  check(
    /^\/[a-zA-Z0-9_./-]+$/.test(root) && /^scope-[a-f0-9]{24}$/.test(p.q),
    'unsafe command path',
  );
  return `python3 -I ${root}/scripts/loop-scope/offline.py ${p.q}`;
}
