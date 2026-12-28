"""Materialize only pinned local inputs for an assigned npm test. Not a sandbox."""
import hashlib, json, os, re, shutil, signal, stat, subprocess, sys, tempfile
from pathlib import Path


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def regular(f):
    s = f.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and f.resolve() == f, 'unsafe file')
    return s


def main():
    here = Path(__file__).resolve().parent
    require(len(sys.argv) == 2, 'expected queue')
    b = json.loads(subprocess.check_output(['node', here/'fixture-binding.mjs', sys.argv[1]]))
    src, work = Path(b['repo']), Path(b['work'])
    manifest = here.parents[1]/'configs'/'fixtures'/(b['name']+'.json')
    s = regular(manifest)
    require(s.st_uid == os.getuid() and not s.st_mode & 0o022, 'unsafe manifest')
    raw = manifest.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == b['fixtureHash'], 'manifest drift')
    m = json.loads(raw)
    require(set(m) <= {'version','roots','files','trees','sha256','browserCache','shots'} and
            m['version'] == 1 and all(type(m[k]) is list for k in ('roots','files','trees')) and
            type(m.get('shots',False)) is bool and re.fullmatch('[a-f0-9]{64}',m['sha256']), 'invalid manifest')
    roots = m['roots']
    require(roots and len(set(roots)) == len(roots) and all(re.fullmatch('[A-Za-z0-9_][A-Za-z0-9_.-]*',r) for r in roots),'unsafe roots')
    inputs = set()
    def add(rel, tree):
        p = Path(rel)
        require(str(p)==rel and len(p.parts)>1 and p.parts[0] in roots and not {'..','.git'}.intersection(p.parts)
                and '\\' not in rel and all(ord(c)>=32 for c in rel),'invalid input')
        f = src/p
        require(f.resolve()==f,'input link')
        if tree:
            require(stat.S_ISDIR(f.lstat().st_mode),'invalid tree')
            for child in f.iterdir():
                add(str(child.relative_to(src)),stat.S_ISDIR(child.lstat().st_mode))
        else:
            regular(f)
            require(p not in inputs,'duplicate input')
            inputs.add(p)
    for k in ('files','trees'):
        for rel in m[k]:
            add(rel,k=='trees')
    require({p.parts[0] for p in inputs}==set(roots),'unused roots')
    env = dict(os.environ)
    if 'browserCache' in m:
        cache = m['browserCache']
        require(re.fullmatch(r'\.cache/[\w-]+',cache) is not None,'invalid cache')
        folder = Path.home()/cache
        require(folder.resolve()==folder and folder.is_dir(),'unsafe cache')
        env['PLAYWRIGHT_BROWSERS_PATH']=str(folder)
    owned = {}
    with tempfile.TemporaryDirectory(dir=work) as tmp:
        try:
            for r in roots:
                d = work/r
                d.mkdir(mode=0o700)
                owned[d] = d.lstat()
            digest = hashlib.sha256()
            for p in sorted(inputs):
                f, dst = src/p, work/p
                dst.parent.mkdir(parents=True,exist_ok=True)
                require(dst.parent.resolve()==dst.parent,'destination link')
                expected = regular(f)
                with os.fdopen(os.open(f,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as source, dst.open('xb') as target:
                    require(os.path.samestat(expected,os.fstat(source.fileno())),'source changed')
                    shutil.copyfileobj(source,target)
                digest.update(str(p).encode()+b'\0'+hashlib.sha256(dst.read_bytes()).digest())
            print('fixture sha256:',digest.hexdigest(),flush=True)
            require(digest.hexdigest()==m['sha256'],'fixture drift')
            env.update(TMPDIR=tmp,XDG_CONFIG_HOME=tmp,XDG_CACHE_HOME=tmp,npm_config_cache=tmp,
                       npm_config_offline='true',npm_config_update_notifier='false')
            if m.get('shots'):
                env['SHOT_DIR']=str(Path(tmp)/'shots')
            child=subprocess.Popen(['npm','test'],env=env,start_new_session=True)
            try:
                return child.wait(timeout=180)
            except BaseException:
                try:
                    os.killpg(child.pid,signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()
                raise
        finally:
            errors=[]
            for d, old in owned.items():
                try:
                    require(os.path.samestat(old,d.lstat()),'fixture root replaced')
                    shutil.rmtree(d)
                except Exception as e:
                    errors.append(str(e))
            require(not errors, '; '.join(errors))


if __name__ == '__main__':
    for sig in (signal.SIGTERM,signal.SIGHUP):
        signal.signal(sig,lambda *_: sys.exit(1))
    sys.exit(main())
