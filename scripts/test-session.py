"""Operator-opened, short-lived Linux test window. Never a queue approval."""
import argparse, base64, hashlib, json, os, re, socket, stat, subprocess, tempfile, time
from pathlib import Path
import runpy
assets_api = runpy.run_path(str(Path(__file__).with_name('test_session_assets.py')))

def require(ok):
    if not ok:
        raise ValueError("invalid plan, input or session")

def load(file):
    raw = file.read_bytes()
    p = json.loads(raw)
    assets_api['validate'](p.get('assets',{}))
    require(set(p)-{'assets'} == {'project','entry','files','rounds','seconds','window'})
    for k, cap in [('rounds',12),('seconds',300),('window',7200)]:
        require(type(p[k]) is int and 0 < p[k] <= cap)
    require(p['seconds'] <= p['window'])
    require(re.fullmatch('[a-zA-Z0-9_-]{1,64}',p['project']))
    names = p['files']
    require(isinstance(names,list) and 0 < len(names) <= 256 and len(set(names)) == len(names))
    for n in names+[p['entry']]:
        require(re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,119}',n))
    require(p['entry'] not in names and p['entry'].endswith('.py'))
    return p

def snapshot(root, names):
    out = {}
    budget = 8*1024*1024
    for name in names:
        with os.fdopen(os.open(root/name, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as f:
            require(stat.S_ISREG(os.fstat(f.fileno()).st_mode))
            data = f.read(budget+1)
            budget -= len(data)
            require(budget >= 0)
            out[name] = base64.b64encode(data).decode()
    return out

# Launched as a dynamic user, never as root. No host input directory mounted.
WORKER = """
import sys,os,json,tempfile,subprocess,socket,base64,signal,time
from pathlib import Path
def check():
    if os.getuid()==0 or [n for _,n in socket.if_nameindex()]!=['lo'] or not os.statvfs('/').f_flag & os.ST_RDONLY:
        raise SystemExit(2)
    if os.access('/home',os.R_OK|os.X_OK) or 'NoNewPrivs:\\t1' not in Path('/proc/self/status').read_text():
        raise SystemExit(2)
check()
import hashlib,stat
expected=json.loads(sys.stdin.readline())
base=Path('/opt/loop-assets')
actual={}
for alias in expected['aliases']:
    tree=base/alias
    if not os.statvfs(tree).f_flag & os.ST_RDONLY: raise SystemExit(2)
    for f in tree.rglob('*'):
        if f.is_symlink(): raise SystemExit(2)
        if f.is_dir(): continue
        if not f.is_file(): raise SystemExit(2)
        digest=hashlib.sha256()
        with f.open('rb') as src:
            while chunk:=src.read(1048576): digest.update(chunk)
        actual[str(f.relative_to(base))]=[digest.hexdigest(),stat.S_IMODE(f.stat().st_mode)]
if actual!=expected['files']: raise SystemExit(2)
print('ready',flush=True)
for line in sys.stdin:
    check()
    entry,files,limit=json.loads(line)
    with tempfile.TemporaryDirectory() as d:
        for name,value in files.items():
            if Path(name).name!=name or name in ('','.','..'): raise SystemExit(2)
            (Path(d)/name).write_bytes(base64.b64decode(value,validate=True))
        with open(os.devnull,'wb') as null:
            child=subprocess.Popen(['/usr/bin/python3','-ISB',entry],cwd=d,start_new_session=True,
                env=dict(HOME=d,TMPDIR=d,PATH='/usr/bin:/bin',LANG='C.UTF-8'),
                stdin=subprocess.DEVNULL,stdout=null,stderr=null)
            try: rc=child.wait(timeout=limit)
            except subprocess.TimeoutExpired: raise SystemExit(3)
            try: os.killpg(child.pid,0)
            except ProcessLookupError: pass
            else: raise SystemExit(4)
    check()
    print(rc,flush=True)
    if rc!=1: break
"""

def command(window, mounts=()):
    props=['DynamicUser=yes','PrivateNetwork=yes','PrivateTmp=yes','PrivateDevices=yes',
           'ProtectHome=yes','ProtectSystem=strict','NoNewPrivileges=yes','UMask=0077',
           'RestrictSUIDSGID=yes','CapabilityBoundingSet=','TasksMax=256','MemoryMax=2G',
           'ProtectControlGroups=yes','ProtectKernelTunables=yes','ProtectKernelModules=yes',
           'KillMode=control-group','TimeoutStopSec=5','RuntimeMaxSec='+str(window)]
    if mounts:
        props.append('TemporaryFileSystem=/opt:ro')
        for folder in mounts:
            require(re.fullmatch(r'/tmp/loop-assets-[a-z0-9_]+/[a-z][a-z0-9_-]{0,31}',str(folder)))
            props.append('BindReadOnlyPaths='+str(folder)+':/opt/loop-assets/'+folder.name)
    return ['/usr/bin/sudo','-k','--','/usr/bin/systemd-run','--quiet','--wait','--pipe','--collect',
            '--working-directory=/tmp',*['--property='+v for v in props],'/usr/bin/python3','-ISBu','-c',WORKER]

def serve(p,root,entry,server,proc,audit):
    end=time.monotonic()+p['window']
    require(proc.stdout.readline()=='ready\n')
    print('open',flush=True)
    for i in range(1,p['rounds']+1):
        remaining=int(end-time.monotonic())
        if remaining<1: break
        server.settimeout(remaining)
        try: conn,_=server.accept()
        except TimeoutError: break
        with conn:
            conn.settimeout(2)
            op=conn.recv(2)
            if op==b'S':
                conn.sendall(b'stopping\n')
                break
            require(op==b'R')
            data={**entry,**snapshot(root,p['files'])}
            limit=min(p['seconds'],int(end-time.monotonic()))
            require(limit>0)
            payload=json.dumps([p['entry'],data,limit])
            digest=hashlib.sha256(json.dumps(data,sort_keys=True).encode()).hexdigest()
            print(i,digest,'started',file=audit,flush=True)
            proc.stdin.write(payload+'\n')
            proc.stdin.flush()
            result=proc.stdout.readline().strip()
            status={'0':'passed','1':'failed'}.get(result,'aborted')
            print(i,digest,status,file=audit,flush=True)
            conn.sendall(f'{i} {status}\n'.encode())
            if status!='failed': break

def main():
    with tempfile.TemporaryDirectory(prefix='loop-assets-',dir='/tmp') as tmp:
        return controller(Path(tmp))

def controller(tmp):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['plan','open','run','stop'])
    parser.add_argument('file',type=Path)
    args=parser.parse_args()
    os.umask(0o077)
    require(os.getuid()!=0)
    file=args.file.resolve(strict=True)
    p=load(file)
    root=file.parent
    key=hashlib.sha256(str(file).encode()).hexdigest()[:20]
    directory=Path('/run/user')/str(os.getuid())
    addr=str(directory/('loop-'+key+'.sock'))
    with socket.socket(socket.AF_UNIX) as sock:
        if args.action in ('run','stop'):
            sock.connect(addr)
            sock.sendall(b'R' if args.action=='run' else b'S')
            reply=sock.recv(128)
            require(reply)
            print(reply.decode().strip())
            return 0 if reply.endswith((b' passed\n',b'stopping\n')) else 1
        entry=snapshot(root,[p['entry']])
        snapshot(root,p['files'])
        print(json.dumps(p), 'fixed entry SHA256:',hashlib.sha256(base64.b64decode(entry[p['entry']])).hexdigest())
        assets=p.get('assets',{})
        hashes=assets_api['stage'](root,assets,tmp)
        meta=json.dumps(dict(aliases=sorted(assets),files=hashes),sort_keys=True)
        digest=hashlib.sha256(meta.encode()).hexdigest()
        print('asset files:',len(hashes),'SHA256:',digest)
        if args.action=='plan': return 0
        require(directory.stat().st_uid==os.getuid() and not directory.stat().st_mode&0o077)
        require(os.isatty(0) and input('Allow mutable local test inputs only. Type project name: ')==p['project'])
        sock.bind(addr)
        try:
            sock.listen(1)
            with tempfile.NamedTemporaryFile(mode='w',dir=root,prefix='.loop-audit-',delete=False) as audit:
                print('audit:',audit.name,flush=True)
                print(json.dumps(p),digest,hashlib.sha256(json.dumps(entry).encode()).hexdigest(),file=audit,flush=True)
                with subprocess.Popen(command(p['window'],[tmp/name for name in assets]),stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as proc:
                    proc.stdin.write(meta+chr(10))
                    proc.stdin.flush()
                    try: serve(p,root,entry,sock,proc,audit)
                    finally: proc.stdin.close()
                require(proc.returncode==0)
        finally:
            Path(addr).unlink(missing_ok=True)
    return 0

if __name__=='__main__':
    raise SystemExit(main())
